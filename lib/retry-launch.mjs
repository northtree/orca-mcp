/**
 * Launch-context normalization and argv construction for `worktree create`
 * and `action="retry-launch"` recovery.
 *
 * Pure module (no process I/O) so unit tests can verify legacy, isolated,
 * override, and fail-fast missing-agent behavior directly.
 */

export const OPERATION_ID_RE = /^[A-Za-z0-9:_-]{1,128}$/;

function cleanStr(value) {
  if (value == null) return null;
  const s = String(value).trim();
  return s !== '' ? s : null;
}

/**
 * Format a repo selector the way Orca `worktree create --repo` expects:
 * preserve explicit `scheme:` prefixes; prefix bare absolute paths with `path:`.
 *
 * @param {string | null | undefined} repo
 * @returns {string | null}
 */
export function formatOrcaRepoArg(repo) {
  const r = cleanStr(repo);
  if (!r) return null;
  if (r.includes(':')) return r;
  if (r.startsWith('/')) return `path:${r}`;
  return r;
}

/**
 * Build the `orca worktree create` argv (without `--retry-launch`).
 *
 * Legacy mode includes `--agent <agent>`.
 * Isolated mode (`isolated === true`, NAS-255) deliberately omits `--agent`
 * because the worker runs via a follow-up `terminal create --command`.
 *
 * @param {{
 *   name?: string | null,
 *   agent?: string | null,
 *   repo?: string | null,
 *   worktree?: string | null,
 *   setup?: string | null,
 *   baseBranch?: string | null,
 *   isolated?: boolean,
 * }} [opts]
 * @returns {string[]}
 */
export function buildWorktreeCreateArgv({
  name = null,
  agent = null,
  repo = null,
  worktree = null,
  setup = null,
  baseBranch = null,
  isolated = false,
} = {}) {
  const argv = ['worktree', 'create'];
  const cleanName = cleanStr(name);
  const cleanAgent = cleanStr(agent);
  const repoArg = formatOrcaRepoArg(repo);
  const cleanWorktree = cleanStr(worktree);
  const cleanSetup = cleanStr(setup);
  const cleanBaseBranch = cleanStr(baseBranch);

  if (cleanName) argv.push('--name', cleanName);
  if (!isolated && cleanAgent) argv.push('--agent', cleanAgent);
  if (repoArg) argv.push('--repo', repoArg);
  argv.push('--json');
  if (cleanWorktree === 'new-top-level') argv.push('--no-parent');
  if (cleanSetup) argv.push('--setup', cleanSetup);
  if (cleanBaseBranch) argv.push('--base-branch', cleanBaseBranch);
  return argv;
}

/**
 * Return a copy of an argv array with any pre-existing `--retry-launch`
 * option removed.
 *
 * @param {string[]} argv
 * @returns {string[]}
 */
function stripRetryLaunchOption(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = String(argv[i]);
    if (tok === '--retry-launch') {
      i += 1;
      continue;
    }
    if (tok.startsWith('--retry-launch=')) {
      continue;
    }
    out.push(tok);
  }
  return out;
}

function hasFlag(argv, flag) {
  return argv.some((tok) => tok === flag || tok.startsWith(`${flag}=`));
}

function extractFlagValue(argv, flag) {
  if (!Array.isArray(argv)) return null;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = String(argv[i]);
    if (tok === flag && i + 1 < argv.length) {
      return cleanStr(argv[i + 1]);
    }
    if (tok.startsWith(`${flag}=`)) {
      return cleanStr(tok.slice(flag.length + 1));
    }
  }
  return null;
}

/**
 * Resolve the exact Orca CLI argv for `action="retry-launch"`.
 *
 * Precedence:
 *   1. Explicit retry-launch action inputs (`agent`, `repo`, `name`, `setup`,
 *      `worktree`, `baseBranch`) override stored registry context.
 *   2. Stored registry context (`storedContext`) supplies the original launch
 *      fields (and verbatim `argv` when no overrides are given).
 *
 * Behavior by mode:
 *   - Isolated (`storedContext?.isolated === true`): replays the isolated
 *     `worktree create` argv (never adds `--agent`) + `--retry-launch <opId>`.
 *   - Legacy / unknown (`isolated !== true`): requires a resolvable `agent`.
 *     If neither overrides nor stored context provide one, returns
 *     `{ ok: false, error: 'missing_agent', detail }` before calling Orca.
 *
 * @param {{
 *   operationId?: string | null,
 *   storedContext?: {
 *     agent?: string | null,
 *     name?: string | null,
 *     repo?: string | null,
 *     worktree?: string | null,
 *     setup?: string | null,
 *     baseBranch?: string | null,
 *     isolated?: boolean,
 *     argv?: string[] | null,
 *   } | null,
 *   overrides?: {
 *     agent?: string | null,
 *     name?: string | null,
 *     repo?: string | null,
 *     worktree?: string | null,
 *     setup?: string | null,
 *     baseBranch?: string | null,
 *     base_branch?: string | null,
 *   } | null,
 * }} [params]
 * @returns {{
 *   ok: true,
 *   operationId: string,
 *   argv: string[],
 *   isolated: boolean,
 *   source: 'stored_argv' | 'stored_context' | 'override' | 'merged',
 *   context: {
 *     agent: string | null,
 *     name: string | null,
 *     repo: string | null,
 *     worktree: string | null,
 *     setup: string | null,
 *     baseBranch: string | null,
 *     isolated: boolean,
 *   },
 * } | {
 *   ok: false,
 *   error: 'invalid_operation_id' | 'missing_agent',
 *   detail: string,
 * }}
 */
export function resolveRetryLaunchArgv({
  operationId,
  storedContext = null,
  overrides = null,
} = {}) {
  const opId = cleanStr(operationId) || '';
  if (!OPERATION_ID_RE.test(opId)) {
    return {
      ok: false,
      error: 'invalid_operation_id',
      detail: 'operationId is required and must match ^[A-Za-z0-9:_-]{1,128}$.',
    };
  }

  const stored = storedContext && typeof storedContext === 'object' ? storedContext : null;
  const ov = overrides && typeof overrides === 'object' ? overrides : {};

  const ovAgent = cleanStr(ov.agent);
  const ovName = cleanStr(ov.name);
  const ovRepo = formatOrcaRepoArg(ov.repo);
  const ovWorktree = cleanStr(ov.worktree);
  const ovSetup = cleanStr(ov.setup);
  const ovBaseBranch = cleanStr(ov.baseBranch ?? ov.base_branch);

  const hasNonAgentOverride = Boolean(
    ovName || ovRepo || ovWorktree || ovSetup || ovBaseBranch,
  );
  const hasAnyOverride = Boolean(ovAgent || hasNonAgentOverride);

  const isolated = stored?.isolated === true;

  const storedArgv =
    Array.isArray(stored?.argv) && stored.argv.length >= 2
      ? stripRetryLaunchOption(stored.argv)
      : null;

  const storedAgent = cleanStr(stored?.agent) || extractFlagValue(storedArgv, '--agent');
  const storedName = cleanStr(stored?.name) || extractFlagValue(storedArgv, '--name');
  const storedRepo = formatOrcaRepoArg(stored?.repo) || formatOrcaRepoArg(extractFlagValue(storedArgv, '--repo'));
  const storedWorktree =
    cleanStr(stored?.worktree) ||
    (storedArgv && hasFlag(storedArgv, '--no-parent') ? 'new-top-level' : null);
  const storedSetup = cleanStr(stored?.setup) || extractFlagValue(storedArgv, '--setup');
  const storedBaseBranch = cleanStr(stored?.baseBranch) || extractFlagValue(storedArgv, '--base-branch');

  const merged = {
    agent: ovAgent || storedAgent || null,
    name: ovName || storedName || null,
    repo: ovRepo || storedRepo || null,
    worktree: ovWorktree || storedWorktree || null,
    setup: ovSetup || storedSetup || null,
    baseBranch: ovBaseBranch || storedBaseBranch || null,
    isolated,
  };

  // Isolated mode (NAS-255): NEVER pass --agent to `worktree create`.
  if (isolated) {
    if (storedArgv && !hasNonAgentOverride && !hasFlag(storedArgv, '--agent')) {
      const argv = [...storedArgv];
      if (!hasFlag(argv, '--json')) argv.push('--json');
      argv.push('--retry-launch', opId);
      return {
        ok: true,
        operationId: opId,
        argv,
        isolated: true,
        source: 'stored_argv',
        context: merged,
      };
    }

    const argv = buildWorktreeCreateArgv({
      ...merged,
      isolated: true,
    });
    argv.push('--retry-launch', opId);
    return {
      ok: true,
      operationId: opId,
      argv,
      isolated: true,
      source: hasNonAgentOverride ? 'merged' : 'stored_context',
      context: merged,
    };
  }

  // Legacy or unknown mode: Orca CLI requires --agent on --retry-launch.
  if (!merged.agent) {
    return {
      ok: false,
      error: 'missing_agent',
      detail:
        'Cannot invoke --retry-launch without --agent: no stored launch context was found ' +
        'for this launch and no agent argument was provided. ' +
        `Pass agent (and optionally repo, name, setup, worktree, baseBranch) on ` +
        `orca{action:"retry-launch",operationId:"${opId}",agent:"<agent>"}.`,
    };
  }

  if (storedArgv && !hasAnyOverride && hasFlag(storedArgv, '--agent')) {
    const argv = [...storedArgv];
    if (!hasFlag(argv, '--json')) argv.push('--json');
    argv.push('--retry-launch', opId);
    return {
      ok: true,
      operationId: opId,
      argv,
      isolated: false,
      source: 'stored_argv',
      context: merged,
    };
  }

  const argv = buildWorktreeCreateArgv({
    ...merged,
    isolated: false,
  });
  argv.push('--retry-launch', opId);
  const source = stored
    ? (hasAnyOverride ? 'merged' : 'stored_context')
    : 'override';

  return {
    ok: true,
    operationId: opId,
    argv,
    isolated: false,
    source,
    context: merged,
  };
}
