/**
 * Project repository provisioning & inventory for orca-mcp.
 *
 * Pure helpers + injectable I/O (`runGit`, `fs`) — no process I/O at import time.
 * Clone URLs are always constructed from strictly validated `owner` / `repo`
 * segments (`https://github.com/<owner>/<repo>.git`); raw user-supplied URLs
 * are never passed to git.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactValue } from './audit.mjs';

const SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
const GITHUB_HTTPS_PREFIX_RE = /^https:\/\/github\.com\//i;
const MAX_ERR_DETAIL_CHARS = 1500;

/**
 * Validate a single GitHub owner or repo path segment.
 * Must match `^[A-Za-z0-9_.-]+$`, must not be `.` or `..`, and must not start with `-`.
 *
 * @param {unknown} seg
 * @returns {boolean}
 */
function isValidSegment(seg) {
  if (typeof seg !== 'string' || !seg) return false;
  if (seg === '.' || seg === '..') return false;
  if (seg.startsWith('-')) return false;
  return SEGMENT_RE.test(seg);
}

/**
 * Parse a repo selector into `{ owner, repo }` or `null`.
 *
 * Accepted forms:
 *   - `owner/repo`
 *   - `name:owner/repo`
 *   - `https://github.com/owner/repo` (optional `.git`, optional trailing `/`)
 *
 * Rejected: `path:...`, `id:...`, traversal (`..`), leading `-`, non-GitHub URLs,
 * credentials in URL, query strings, extra path segments, empty segments.
 *
 * @param {unknown} selector
 * @returns {{ owner: string, repo: string } | null}
 */
export function parseOwnerRepo(selector) {
  if (typeof selector !== 'string') return null;
  let s = selector.trim();
  if (!s) return null;

  let fromUrl = false;
  if (GITHUB_HTTPS_PREFIX_RE.test(s)) {
    fromUrl = true;
    s = s.replace(GITHUB_HTTPS_PREFIX_RE, '');
    // Strip a single trailing slash (e.g. https://github.com/owner/repo/)
    if (s.endsWith('/')) s = s.slice(0, -1);
  } else if (s.startsWith('name:')) {
    s = s.slice('name:'.length);
  } else if (s.includes(':')) {
    // Reject path:, id:, http://, ssh://, git@, etc.
    return null;
  }

  const parts = s.split('/');
  if (parts.length !== 2) return null;

  const owner = parts[0];
  let repo = parts[1];
  if (fromUrl && repo.endsWith('.git')) {
    repo = repo.slice(0, -'.git'.length);
  }

  if (!isValidSegment(owner) || !isValidSegment(repo)) return null;
  return { owner, repo };
}

/**
 * Construct the canonical unauthenticated HTTPS clone URL from validated segments.
 * Never accepts a raw URL.
 *
 * @param {string} owner
 * @param {string} repo
 * @returns {string}
 */
export function buildCloneUrl(owner, repo) {
  if (!isValidSegment(owner) || !isValidSegment(repo)) {
    throw new Error('Invalid GitHub owner or repo segment');
  }
  return `https://github.com/${owner}/${repo}.git`;
}

/**
 * Resolve the projects base directory.
 * Uses `ORCA_BRIDGE_PROJECTS_DIR` if set and absolute, else `~/code`.
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function projectsDir(env = process.env) {
  const raw = env && typeof env.ORCA_BRIDGE_PROJECTS_DIR === 'string'
    ? env.ORCA_BRIDGE_PROJECTS_DIR.trim()
    : '';
  if (raw && path.isAbsolute(raw)) {
    return path.resolve(raw);
  }
  return path.join(os.homedir(), 'code');
}

/**
 * Resolve `<dir>/<repo>` and reject if the resolved path escapes `dir`.
 *
 * @param {string} dir
 * @param {string} repo
 * @returns {string}
 */
export function projectPath(dir, repo) {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new Error('projectsDir must be a non-empty path');
  }
  if (typeof repo !== 'string' || !repo || repo === '.' || repo === '..' || repo.includes('/') || repo.includes('\\')) {
    throw new Error(`Invalid project repo name: ${String(repo)}`);
  }
  const base = path.resolve(dir);
  const target = path.resolve(base, repo);
  const rel = path.relative(base, target);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Project path escapes projectsDir: ${repo}`);
  }
  return target;
}

/**
 * Normalize a remote URL for equality comparison (trim, strip trailing `/` and `.git`).
 * SSH remotes (`git@github.com:owner/repo.git`, `ssh://git@github.com/owner/repo.git`)
 * normalize to the same HTTPS form — Mac checkouts are commonly SSH-cloned and
 * must not trip `project_remote_mismatch` against the constructed HTTPS URL.
 * @param {unknown} url
 * @returns {string}
 */
function normalizeRemoteUrl(url) {
  let s = String(url || '').trim();
  const ssh = s.match(/^(?:ssh:\/\/)?git@github\.com[:/](.+)$/i);
  if (ssh) s = `https://github.com/${ssh[1]}`;
  return s
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
}

/**
 * Extract GitHub owner from a remote URL (https or ssh github.com) for inventory display.
 * @param {unknown} remoteUrl
 * @returns {string | null}
 */
export function parseGithubOwnerFromRemote(remoteUrl) {
  const raw = String(remoteUrl || '').trim();
  if (!raw) return null;
  const httpsParsed = parseOwnerRepo(raw);
  if (httpsParsed) return httpsParsed.owner;
  const sshMatch = raw.match(/^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (sshMatch && isValidSegment(sshMatch[1]) && isValidSegment(sshMatch[2])) {
    return sshMatch[1];
  }
  return null;
}

/**
 * Redact potential credentials and bound error detail size.
 * @param {unknown} text
 * @returns {string}
 */
function redactGitError(text) {
  let s = String(text || '').trim();
  if (!s) return '';
  // Scrub any embedded user:pass@ in URLs just in case git echoed a configured credential helper URL.
  s = s.replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@');
  s = String(redactValue(s, 'stderr'));
  if (s.length > MAX_ERR_DETAIL_CHARS) {
    s = `…[truncated]…${s.slice(-MAX_ERR_DETAIL_CHARS)}`;
  }
  return s;
}

function gitSucceeded(res) {
  return Boolean(res && res.code === 0 && !res.spawnError && !res.timedOut);
}

/**
 * Build the Orca project id for a GitHub repo (`github:<owner>/<repo>`), the
 * id `orca project setup-existing-folder --project` expects for GitHub remotes.
 *
 * @param {string} owner
 * @param {string} repo
 * @returns {string}
 */
export function buildOrcaProjectId(owner, repo) {
  if (!isValidSegment(owner) || !isValidSegment(repo)) {
    throw new Error('Invalid GitHub owner or repo segment');
  }
  return `github:${owner}/${repo}`;
}

/**
 * Build argv for `orca project setup-existing-folder` importing an existing
 * local folder as an Orca project on the local host. Argv only — no shell,
 * no user-supplied raw values (owner/repo/path are validated by the caller).
 *
 * @param {{ owner: string, repo: string, path: string }} opts
 * @returns {string[]}
 */
export function buildSetupExistingFolderArgv({ owner, repo, path: localPath }) {
  if (!isValidSegment(owner) || !isValidSegment(repo)) {
    throw new Error('Invalid GitHub owner or repo segment');
  }
  if (typeof localPath !== 'string' || !localPath) {
    throw new Error('project path must be a non-empty string');
  }
  return [
    'project', 'setup-existing-folder',
    '--project', buildOrcaProjectId(owner, repo),
    '--host', 'local',
    '--path', localPath,
    '--kind', 'git',
    '--json',
  ];
}

/**
 * Parse an `orca … --json` envelope from stdout: whole-output JSON first,
 * else the last JSON-object line (mirrors the bridge's envelope parsing —
 * Orca may prefix output with non-JSON lines).
 *
 * @param {unknown} stdout
 * @returns {Record<string, unknown> | null}
 */
export function parseOrcaJsonEnvelope(stdout) {
  const whole = String(stdout || '').trim();
  if (!whole) return null;
  const candidates = [whole, ...whole.split('\n').map((l) => l.trim()).reverse()];
  for (const candidate of candidates) {
    if (!candidate.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* not an envelope — try the previous candidate */ }
  }
  return null;
}

/** Match error text indicating the Orca project is already registered. */
const ALREADY_REGISTERED_RE = /already\s+(exists|registered|set[- ]?up|imported)/i;

/**
 * Register a local checkout as an Orca project (`orca project
 * setup-existing-folder`). Without this step Orca's own project store has no
 * entry for the repo and `orca worktree create --repo path:<localPath>` fails
 * with `agent_session_operation_unknown` / launch unknown — observed live
 * 2026-12-07 for northtree/hanzi-app (worktree list showed no hanzi-app
 * entries while older projects worked; after running this command manually
 * the same dispatch created worktree `ha-mxck5b4c-2055`).
 *
 * - Success returns `{ ok: true, registered: true, projectId, setupId, repoId }`.
 *   `setup-existing-folder` nests ids under `result.result` (`result.project.id`,
 *   `result.setup.id`, `result.setup.repoId` / `result.repo.id`); a flat
 *   `result` shape is accepted too.
 * - Already-registered is NOT a failure: returns `registered: true` with
 *   `alreadyRegistered: true` (ids included when the CLI echoes them).
 * - Any other failure returns `{ ok: false, code: 'project_register_failed',
 *   detail }` — callers fail fast with the manual command instead of letting
 *   a later `worktree create` fail with an opaque launch-unknown.
 *
 * @param {{
 *   owner: string,
 *   repo: string,
 *   path: string,
 *   runOrca: (argv: string[], opts?: object) => Promise<{ code: number|null, stdout?: string, stderr?: string, spawnError?: string, timedOut?: boolean }>,
 * }} opts
 */
export async function registerOrcaProject({ owner, repo, path: localPath, runOrca }) {
  if (!isValidSegment(owner) || !isValidSegment(repo)) {
    return {
      ok: false,
      code: 'invalid_repo',
      detail: 'Invalid owner/repo selector.',
    };
  }
  if (typeof localPath !== 'string' || !localPath) {
    return {
      ok: false,
      code: 'invalid_project_path',
      detail: 'Project path must be a non-empty string.',
    };
  }
  if (typeof runOrca !== 'function') {
    throw new Error('runOrca function is required');
  }

  const projectId = buildOrcaProjectId(owner, repo);
  const argv = buildSetupExistingFolderArgv({ owner, repo, path: localPath });
  const res = await runOrca(argv, { timeoutMs: 60_000 });
  const envelope = parseOrcaJsonEnvelope(res?.stdout);

  const extractIds = (env) => {
    if (!env || typeof env !== 'object') return { setupId: null, repoId: null };
    const result = env.result;
    if (!result || typeof result !== 'object') return { setupId: null, repoId: null };
    const inner = result.result && typeof result.result === 'object' ? result.result : result;
    const setup = inner.setup && typeof inner.setup === 'object' ? inner.setup : null;
    const repoObj = inner.repo && typeof inner.repo === 'object' ? inner.repo : null;
    return {
      setupId: (setup && typeof setup.id === 'string' && setup.id) || null,
      repoId: (setup && typeof setup.repoId === 'string' && setup.repoId)
        || (repoObj && typeof repoObj.id === 'string' && repoObj.id)
        || null,
    };
  };

  if (gitSucceeded(res) && envelope && envelope.ok === true) {
    const { setupId, repoId } = extractIds(envelope);
    return {
      ok: true,
      registered: true,
      alreadyRegistered: false,
      projectId,
      setupId,
      repoId,
    };
  }

  const errorText = [
    envelope && envelope.error ? String(envelope.error.message || envelope.error.code || envelope.error) : '',
    String(res?.stderr || ''),
    String(res?.stdout || ''),
  ].join(' ').trim();
  if (ALREADY_REGISTERED_RE.test(errorText)) {
    const { setupId, repoId } = extractIds(envelope);
    return {
      ok: true,
      registered: true,
      alreadyRegistered: true,
      projectId,
      setupId,
      repoId,
      detail: 'Orca project already registered.',
    };
  }

  const detail = res?.spawnError
    ? `orca spawn failed: ${res.spawnError}`
    : res?.timedOut
      ? 'orca project setup-existing-folder timed out'
      : redactGitError(errorText)
        || `orca project setup-existing-folder failed (exit ${res?.code ?? 'unknown'})`;
  return {
    ok: false,
    code: 'project_register_failed',
    projectId,
    detail: `${detail}. Manual fix on the Mac: orca project setup-existing-folder --project ${projectId} --host local --path ${localPath} --kind git --json`,
  };
}

function gitFailureText(res, fallback) {
  if (!res) return fallback;
  if (res.spawnError) return `git spawn failed: ${res.spawnError}`;
  if (res.timedOut) return 'git command timed out';
  const raw = (res.stderr || res.stdout || '').trim();
  return redactGitError(raw) || `${fallback} (exit ${res.code ?? 'unknown'})`;
}

/**
 * Ensure `<projectsDir>/<repo>` exists as a git checkout of `owner/repo`.
 *
 * - If `.git` exists: verifies `remote.origin.url` matches the constructed GitHub
 *   HTTPS remote (normalized for trailing `.git`). On mismatch returns
 *   `{ ok: false, code: 'project_remote_mismatch' }` without modifying anything.
 *   If working tree is clean (`git status --porcelain` empty), attempts
 *   `git pull --ff-only origin <branch>` (failure does NOT fail the call).
 * - If missing: clones `https://github.com/<owner>/<repo>.git` into `<projectsDir>/<repo>`.
 *
 * @param {{
 *   projectsDir: string,
 *   owner: string,
 *   repo: string,
 *   runGit: (argv: string[], opts?: object) => Promise<{ code: number|null, stdout?: string, stderr?: string, spawnError?: string, timedOut?: boolean }>,
 *   fs?: Pick<typeof fs, 'existsSync' | 'mkdirSync'>,
 * }} opts
 */
export async function ensureProjectRepo({
  projectsDir: dir,
  owner,
  repo,
  runGit,
  fs: fsImpl = fs,
}) {
  if (!isValidSegment(owner) || !isValidSegment(repo)) {
    return {
      ok: false,
      code: 'invalid_repo',
      detail: 'Invalid owner/repo selector.',
    };
  }
  if (typeof runGit !== 'function') {
    throw new Error('runGit function is required');
  }

  let targetPath;
  try {
    targetPath = projectPath(dir, repo);
  } catch (e) {
    return {
      ok: false,
      code: 'invalid_project_path',
      detail: String(e?.message || e),
    };
  }

  const remoteUrl = buildCloneUrl(owner, repo);
  const gitMarker = path.join(targetPath, '.git');

  if (fsImpl.existsSync(gitMarker)) {
    const remoteRes = await runGit(['-C', targetPath, 'config', '--get', 'remote.origin.url']);
    const actualRemote = gitSucceeded(remoteRes) ? String(remoteRes.stdout || '').trim() : '';
    if (!actualRemote || normalizeRemoteUrl(actualRemote) !== normalizeRemoteUrl(remoteUrl)) {
      return {
        ok: false,
        code: 'project_remote_mismatch',
        path: targetPath,
        expectedRemote: remoteUrl,
        actualRemote: actualRemote ? redactGitError(actualRemote) : null,
        detail: actualRemote
          ? `Existing checkout at ${targetPath} has remote "${redactGitError(actualRemote)}", expected "${remoteUrl}". Leaving checkout untouched.`
          : `Existing checkout at ${targetPath} has no readable origin remote (expected "${remoteUrl}"). Leaving checkout untouched.`,
      };
    }

    const branchRes = await runGit(['-C', targetPath, 'rev-parse', '--abbrev-ref', 'HEAD']);
    const branch = gitSucceeded(branchRes) ? String(branchRes.stdout || '').trim() || null : null;

    const commitRes = await runGit(['-C', targetPath, 'rev-parse', 'HEAD']);
    let commit = gitSucceeded(commitRes) ? String(commitRes.stdout || '').trim() || null : null;

    const statusRes = await runGit(['-C', targetPath, 'status', '--porcelain']);
    const isClean = gitSucceeded(statusRes) && String(statusRes.stdout || '').trim() === '';

    let pulled = false;
    let pullError;
    if (isClean && branch && branch !== 'HEAD') {
      const pullRes = await runGit(['-C', targetPath, 'pull', '--ff-only', 'origin', branch]);
      if (gitSucceeded(pullRes)) {
        pulled = true;
        const afterCommit = await runGit(['-C', targetPath, 'rev-parse', 'HEAD']);
        if (gitSucceeded(afterCommit)) {
          commit = String(afterCommit.stdout || '').trim() || commit;
        }
      } else {
        pulled = false;
        pullError = gitFailureText(pullRes, 'git pull --ff-only failed');
      }
    }

    return {
      ok: true,
      owner,
      repo,
      path: targetPath,
      remote: actualRemote,
      branch,
      commit,
      cloned: false,
      pulled,
      ...(pullError ? { pullError } : {}),
    };
  }

  // Missing checkout → clone from constructed unauthenticated HTTPS URL.
  try {
    if (!fsImpl.existsSync(dir)) {
      fsImpl.mkdirSync(dir, { recursive: true });
    }
  } catch (e) {
    return {
      ok: false,
      code: 'project_clone_failed',
      path: targetPath,
      remote: remoteUrl,
      detail: `Failed to create projects directory ${dir}: ${String(e?.message || e)}`,
    };
  }

  const cloneRes = await runGit(['clone', remoteUrl, targetPath]);
  if (!gitSucceeded(cloneRes)) {
    const errText = gitFailureText(cloneRes, 'git clone failed');
    const authHint =
      'Private repos fail to clone over unauthenticated HTTPS — clone the repo on the Mac first, ' +
      'or run action="project-add" after the Mac has git credentials configured.';
    const detail = errText ? `${errText}. ${authHint}` : authHint;
    return {
      ok: false,
      code: 'project_clone_failed',
      path: targetPath,
      remote: remoteUrl,
      detail,
    };
  }

  const branchRes = await runGit(['-C', targetPath, 'rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = gitSucceeded(branchRes) ? String(branchRes.stdout || '').trim() || null : null;

  const commitRes = await runGit(['-C', targetPath, 'rev-parse', 'HEAD']);
  const commit = gitSucceeded(commitRes) ? String(commitRes.stdout || '').trim() || null : null;

  return {
    ok: true,
    owner,
    repo,
    path: targetPath,
    remote: remoteUrl,
    branch,
    commit,
    cloned: true,
    pulled: false,
  };
}

/**
 * List immediate git repository subdirectories under `projectsDir`.
 * Non-git subdirectories are silently skipped; per-repo git errors yield an
 * entry with an `error` field rather than failing the whole listing.
 * A missing `projectsDir` returns `{ ok: true, projects: [] }`.
 *
 * @param {{
 *   projectsDir: string,
 *   runGit: (argv: string[], opts?: object) => Promise<{ code: number|null, stdout?: string, stderr?: string, spawnError?: string, timedOut?: boolean }>,
 *   fs?: Pick<typeof fs, 'existsSync' | 'readdirSync'>,
 * }} opts
 */
export async function listProjectRepos({
  projectsDir: dir,
  runGit,
  fs: fsImpl = fs,
}) {
  if (typeof runGit !== 'function') {
    throw new Error('runGit function is required');
  }
  if (!dir || !fsImpl.existsSync(dir)) {
    return { ok: true, projects: [] };
  }

  let entries;
  try {
    entries = fsImpl.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e?.code === 'ENOENT') return { ok: true, projects: [] };
    return { ok: false, error: String(e?.message || e), projects: [] };
  }

  const dirs = entries
    .filter((entry) => entry && typeof entry.isDirectory === 'function' && entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const projects = [];
  for (const dirname of dirs) {
    const entryPath = path.join(dir, dirname);
    if (!fsImpl.existsSync(path.join(entryPath, '.git'))) {
      continue;
    }

    try {
      const remoteRes = await runGit(['-C', entryPath, 'config', '--get', 'remote.origin.url']);
      const branchRes = await runGit(['-C', entryPath, 'rev-parse', '--abbrev-ref', 'HEAD']);
      const commitRes = await runGit(['-C', entryPath, 'rev-parse', 'HEAD']);

      const remote = gitSucceeded(remoteRes) ? String(remoteRes.stdout || '').trim() || null : null;
      const owner = parseGithubOwnerFromRemote(remote);
      const branch = gitSucceeded(branchRes) ? String(branchRes.stdout || '').trim() || null : null;
      const commit = gitSucceeded(commitRes) ? String(commitRes.stdout || '').trim() || null : null;

      const errors = [];
      if (!gitSucceeded(remoteRes) && (remoteRes?.spawnError || remoteRes?.timedOut || remoteRes?.code !== 1 || String(remoteRes?.stderr || '').trim())) {
        errors.push(gitFailureText(remoteRes, 'remote lookup failed'));
      }
      if (!gitSucceeded(branchRes)) {
        errors.push(gitFailureText(branchRes, 'branch lookup failed'));
      }
      if (!gitSucceeded(commitRes)) {
        errors.push(gitFailureText(commitRes, 'commit lookup failed'));
      }

      const row = {
        repo: dirname,
        owner,
        path: entryPath,
        remote: remote ? redactGitError(remote) : null,
        branch,
        commit,
      };
      if (errors.length) {
        row.error = errors.join('; ');
      }
      projects.push(row);
    } catch (e) {
      projects.push({
        repo: dirname,
        owner: null,
        path: entryPath,
        remote: null,
        branch: null,
        commit: null,
        error: redactGitError(e?.message || e) || 'git inspection failed',
      });
    }
  }

  return { ok: true, projects };
}
