import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatOrcaRepoArg,
  buildWorktreeCreateArgv,
  resolveRetryLaunchArgv,
} from './retry-launch.mjs';
import { planIsolatedAgentPlacement } from './worker-isolation.mjs';

describe('formatOrcaRepoArg', () => {
  it('prefixes bare absolute paths with path: and preserves explicit schemes', () => {
    assert.equal(formatOrcaRepoArg('/Users/northtree/code/hanzi-app'), 'path:/Users/northtree/code/hanzi-app');
    assert.equal(formatOrcaRepoArg('path:/Users/northtree/code/hanzi-app'), 'path:/Users/northtree/code/hanzi-app');
    assert.equal(formatOrcaRepoArg('id:wt_123'), 'id:wt_123');
    assert.equal(formatOrcaRepoArg('name:hanzi-app'), 'name:hanzi-app');
    assert.equal(formatOrcaRepoArg('  '), null);
    assert.equal(formatOrcaRepoArg(null), null);
  });
});

describe('buildWorktreeCreateArgv', () => {
  it('builds legacy worktree create argv with --agent and optional flags in Orca order', () => {
    assert.deepEqual(
      buildWorktreeCreateArgv({
        name: 'ha-mxcgqcyu-5555',
        agent: 'codex',
        repo: '/Users/northtree/code/hanzi-app',
        worktree: 'new-top-level',
        setup: 'run',
        baseBranch: 'main',
        isolated: false,
      }),
      [
        'worktree',
        'create',
        '--name', 'ha-mxcgqcyu-5555',
        '--agent', 'codex',
        '--repo', 'path:/Users/northtree/code/hanzi-app',
        '--json',
        '--no-parent',
        '--setup', 'run',
        '--base-branch', 'main',
      ],
    );
  });

  it('omits --agent when isolated=true', () => {
    const argv = buildWorktreeCreateArgv({
      name: 'ha-iso-1',
      agent: 'omp',
      repo: 'path:/srv/repo',
      worktree: 'new-child',
      setup: 'skip',
      isolated: true,
    });
    assert.equal(argv.includes('--agent'), false);
    assert.deepEqual(argv, [
      'worktree',
      'create',
      '--name', 'ha-iso-1',
      '--repo', 'path:/srv/repo',
      '--json',
      '--setup', 'skip',
    ]);
  });
});

describe('resolveRetryLaunchArgv', () => {
  it('(a) succeeds with stored agent codex and preserves original repo/name/setup flags', () => {
    const res = resolveRetryLaunchArgv({
      operationId: 'op_codex_1',
      storedContext: {
        agent: 'codex',
        name: 'ha-worker-42',
        repo: 'path:/Users/northtree/code/hanzi-app',
        worktree: 'new-top-level',
        setup: 'run',
        baseBranch: 'develop',
        isolated: false,
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.isolated, false);
    assert.equal(res.context.agent, 'codex');
    assert.deepEqual(res.argv, [
      'worktree',
      'create',
      '--name', 'ha-worker-42',
      '--agent', 'codex',
      '--repo', 'path:/Users/northtree/code/hanzi-app',
      '--json',
      '--no-parent',
      '--setup', 'run',
      '--base-branch', 'develop',
      '--retry-launch', 'op_codex_1',
    ]);
  });

  it('(b) rejects retry without any resolvable agent before calling Orca', () => {
    const res = resolveRetryLaunchArgv({
      operationId: '1796599127450-5a2c0e74582946819412f259966d4af1',
      storedContext: null,
      overrides: {},
    });

    assert.equal(res.ok, false);
    assert.equal(res.error, 'missing_agent');
    assert.match(res.detail, /--agent/);
    assert.match(res.detail, /agent/);
  });

  it('rejects legacy stored context lacking agent when no override is supplied', () => {
    const res = resolveRetryLaunchArgv({
      operationId: 'op_no_agent_2',
      storedContext: {
        agent: null,
        name: 'ha-legacy-1',
        repo: 'path:/tmp/repo',
        worktree: 'new-top-level',
        setup: 'run',
        isolated: false,
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.error, 'missing_agent');
    assert.match(res.detail, /--agent/);
  });

  it('(c) reproduces the exact 7 Dec 2026 recoveryCommand argv shape', () => {
    const opId = '1796599127450-5a2c0e74582946819412f259966d4af1';
    const expected = [
      'worktree',
      'create',
      '--name', 'ha-mxcgqcyu-5555',
      '--agent', 'codex',
      '--repo', 'path:/Users/northtree/code/hanzi-app',
      '--json',
      '--no-parent',
      '--setup', 'run',
      '--retry-launch', '1796599127450-5a2c0e74582946819412f259966d4af1',
    ];

    // Via stored verbatim argv (recorded by dispatchWorker)
    const fromStoredArgv = resolveRetryLaunchArgv({
      operationId: opId,
      storedContext: {
        agent: 'codex',
        name: 'ha-mxcgqcyu-5555',
        repo: 'path:/Users/northtree/code/hanzi-app',
        worktree: 'new-top-level',
        setup: 'run',
        baseBranch: '',
        isolated: false,
        argv: [
          'worktree',
          'create',
          '--name', 'ha-mxcgqcyu-5555',
          '--agent', 'codex',
          '--repo', 'path:/Users/northtree/code/hanzi-app',
          '--json',
          '--no-parent',
          '--setup', 'run',
        ],
      },
    });
    assert.equal(fromStoredArgv.ok, true);
    assert.equal(fromStoredArgv.source, 'stored_argv');
    assert.deepEqual(fromStoredArgv.argv, expected);

    // Via structured stored context alone (without argv)
    const fromStructured = resolveRetryLaunchArgv({
      operationId: opId,
      storedContext: {
        agent: 'codex',
        name: 'ha-mxcgqcyu-5555',
        repo: 'path:/Users/northtree/code/hanzi-app',
        worktree: 'new-top-level',
        setup: 'run',
        baseBranch: '',
        isolated: false,
      },
    });
    assert.equal(fromStructured.ok, true);
    assert.equal(fromStructured.source, 'stored_context');
    assert.deepEqual(fromStructured.argv, expected);
  });

  it('gives explicit retry-launch overrides precedence over stored context', () => {
    const res = resolveRetryLaunchArgv({
      operationId: 'op_override_1',
      storedContext: {
        agent: 'omp',
        name: 'ha-orig',
        repo: 'path:/Users/northtree/code/hanzi-app',
        worktree: 'new-top-level',
        setup: 'run',
        baseBranch: 'main',
        isolated: false,
        argv: [
          'worktree',
          'create',
          '--name', 'ha-orig',
          '--agent', 'omp',
          '--repo', 'path:/Users/northtree/code/hanzi-app',
          '--json',
          '--no-parent',
          '--setup', 'run',
          '--base-branch', 'main',
        ],
      },
      overrides: {
        agent: 'codex',
        setup: 'skip',
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.source, 'merged');
    assert.deepEqual(res.argv, [
      'worktree',
      'create',
      '--name', 'ha-orig',
      '--agent', 'codex',
      '--repo', 'path:/Users/northtree/code/hanzi-app',
      '--json',
      '--no-parent',
      '--setup', 'skip',
      '--base-branch', 'main',
      '--retry-launch', 'op_override_1',
    ]);
  });

  it('replays isolated launch argv without --agent and never adds --agent', () => {
    const isoPlan = planIsolatedAgentPlacement(
      {
        worktree: 'new-top-level',
        agent: 'codex',
        name: 'ha-iso-99',
        repo: '/srv/code/hanzi-app',
        setup: 'run',
        baseBranch: '',
        taskId: 'task_iso_1',
      },
      {
        enabled: true,
        workerUser: 'orca-worker',
        workerUid: 994,
        bridgeUid: 997,
        launchWrapper: '/usr/local/lib/orca-mcp/orca-omp-as-worker.sh',
        hmacSecret: 'secret',
        realAgent: 'omp',
        platform: 'linux',
        active: true,
        sameUid: false,
      },
    );

    assert.equal(isoPlan.mode, 'isolated-command');
    assert.equal(isoPlan.worktreeArgv.includes('--agent'), false);

    const res = resolveRetryLaunchArgv({
      operationId: 'op_iso_1',
      storedContext: {
        agent: 'codex',
        name: 'ha-iso-99',
        repo: 'path:/srv/code/hanzi-app',
        worktree: 'new-top-level',
        setup: 'run',
        baseBranch: '',
        isolated: true,
        argv: isoPlan.worktreeArgv,
      },
      overrides: {
        // Even if caller passes agent, isolated worktree create must never add --agent.
        agent: 'codex',
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.isolated, true);
    assert.equal(res.argv.includes('--agent'), false);
    assert.deepEqual(res.argv, [
      ...isoPlan.worktreeArgv,
      '--retry-launch', 'op_iso_1',
    ]);
  });

  it('accepts fallback overrides when no stored context exists', () => {
    const res = resolveRetryLaunchArgv({
      operationId: 'op_fallback_1',
      storedContext: null,
      overrides: {
        agent: 'codex',
        name: 'ha-mxcgqcyu-5555',
        repo: '/Users/northtree/code/hanzi-app',
        worktree: 'new-top-level',
        setup: 'run',
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.source, 'override');
    assert.deepEqual(res.argv, [
      'worktree',
      'create',
      '--name', 'ha-mxcgqcyu-5555',
      '--agent', 'codex',
      '--repo', 'path:/Users/northtree/code/hanzi-app',
      '--json',
      '--no-parent',
      '--setup', 'run',
      '--retry-launch', 'op_fallback_1',
    ]);
  });

  it('validates operationId format and strips duplicate --retry-launch from stored argv', () => {
    const bad = resolveRetryLaunchArgv({
      operationId: 'bad op id!',
      overrides: { agent: 'codex' },
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'invalid_operation_id');

    const dedup = resolveRetryLaunchArgv({
      operationId: 'op_new_2',
      storedContext: {
        agent: 'codex',
        isolated: false,
        argv: [
          'worktree',
          'create',
          '--agent', 'codex',
          '--json',
          '--retry-launch', 'op_old_1',
        ],
      },
    });
    assert.equal(dedup.ok, true);
    assert.deepEqual(dedup.argv, [
      'worktree',
      'create',
      '--agent', 'codex',
      '--json',
      '--retry-launch', 'op_new_2',
    ]);
  });
});
