import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  summarizeMessages,
  nextStepForAwait,
  extractLaunchUnknown,
  classifyWorkerStarted,
} from './await-summary.mjs';

const ORIGINAL_BODY =
  'Wrote the isolation harden and left gitdir sticky. Tests pass. Ready to tag.';
const REJECTED_BODY =
  `Orca rejected this worker_done: The Dispatch capability is missing.\n${ORIGINAL_BODY}`;

function rejectedWorkerDone(overrides = {}) {
  return {
    type: 'worker_done',
    subject: 'Rejected worker_done: isolation harden landed',
    body: REJECTED_BODY,
    payload: {
      taskId: 'task_ce5a70e4267f',
      dispatchId: 'ctx_0599eada41b4',
      outcome: 'succeeded',
      _orcaLifecycleRejection: {
        code: 'dispatch_capability_invalid',
        reason: 'The Dispatch capability is missing.',
      },
    },
    ...overrides,
  };
}

describe('NAS-271 lifecycle-rejected worker_done', () => {
  it('does not report a runtime-rejected worker_done as succeeded', () => {
    const summary = summarizeMessages([rejectedWorkerDone()]);
    assert.notEqual(summary.status, 'worker_done');
    assert.notEqual(summary.worker_done?.outcome, 'succeeded');
    assert.ok(
      summary.rejected_worker_done,
      'rejection must be visible on summary, not only in the message body',
    );
    const code =
      summary.rejected_worker_done?.code || summary.rejected_worker_done;
    assert.equal(code, 'dispatch_capability_invalid');
  });

  it('keeps the original worker body recoverable', () => {
    const summary = summarizeMessages([rejectedWorkerDone()]);
    assert.equal(summary.worker_done.body, REJECTED_BODY);
    assert.match(summary.worker_done.body, /Wrote the isolation harden/);
  });

  it('does not hint release for a rejected worker_done', () => {
    const summary = summarizeMessages([rejectedWorkerDone()]);
    const next = nextStepForAwait(summary, { timedOut: false, deliveryId: 'del_1' });
    assert.notEqual(next.action, 'release');
  });

  it('still treats a genuine accepted worker_done as success', () => {
    const summary = summarizeMessages([
      {
        type: 'worker_done',
        subject: 'isolation harden landed',
        body: ORIGINAL_BODY,
        payload: {
          taskId: 'task_ok',
          dispatchId: 'ctx_ok',
          outcome: 'succeeded',
        },
      },
    ]);
    assert.equal(summary.status, 'worker_done');
    assert.equal(summary.worker_done.outcome, 'succeeded');
    assert.equal(summary.rejected_worker_done, undefined);
    const next = nextStepForAwait(summary, { timedOut: false, deliveryId: 'del_1' });
    assert.equal(next.action, 'release');
  });

  it('parses _orcaLifecycleRejection from a JSON-string payload', () => {
    const summary = summarizeMessages([
      rejectedWorkerDone({
        payload: JSON.stringify({
          taskId: 'task_ce5a70e4267f',
          dispatchId: 'ctx_0599eada41b4',
          outcome: 'succeeded',
          _orcaLifecycleRejection: {
            code: 'dispatch_capability_invalid',
            reason: 'The Dispatch capability is missing.',
          },
        }),
      }),
    ]);
    assert.notEqual(summary.status, 'worker_done');
    assert.notEqual(summary.worker_done?.outcome, 'succeeded');
  });
});

describe('extractLaunchUnknown', () => {
  it('detects agent_session_operation_unknown with operationId in envelope.result', () => {
    const info = extractLaunchUnknown({
      ok: false,
      envelope: {
        ok: false,
        error: {
          code: 'agent_session_operation_unknown',
          message: 'Launch outcome unknown; recover via --retry-launch op_123',
        },
        result: {
          operationId: 'op_123',
          launchOutcome: 'unknown',
          retrySafe: true,
        },
      },
    });
    assert.ok(info);
    assert.equal(info.outcome, 'unknown');
    assert.equal(info.operationId, 'op_123');
    assert.equal(info.retrySafe, true);
    assert.equal(info.code, 'agent_session_operation_unknown');
  });

  it('harvests operation_id from envelope.error details', () => {
    const info = extractLaunchUnknown({
      ok: false,
      envelope: {
        ok: false,
        error: {
          code: 'operation_unknown',
          message: 'worktree create launch failed with unknown outcome',
          details: {
            operation_id: 'op_err_456',
            retry_safe: false,
          },
        },
      },
    });
    assert.ok(info);
    assert.equal(info.operationId, 'op_err_456');
    assert.equal(info.retrySafe, false);
    assert.equal(info.outcome, 'unknown');
  });

  it('detects --retry-launch mention in message and defaults retrySafe=true', () => {
    const info = extractLaunchUnknown({
      ok: false,
      error: 'worktree create --agent failed; retry with --retry-launch op_cli_789',
    });
    assert.ok(info);
    assert.equal(info.operationId, 'op_cli_789');
    assert.equal(info.retrySafe, true);
    assert.equal(info.outcome, 'unknown');
  });

  it('detects launchOutcome unknown text in stderr/message', () => {
    const info = extractLaunchUnknown({
      ok: false,
      stderr: 'error: launchOutcome=unknown for session',
    });
    assert.ok(info);
    assert.equal(info.outcome, 'unknown');
    assert.equal(info.operationId, null);
  });

  it('returns null for normal non-matching failures or empty inputs', () => {
    assert.equal(extractLaunchUnknown(null), null);
    assert.equal(extractLaunchUnknown({}), null);
    assert.equal(
      extractLaunchUnknown({
        ok: false,
        envelope: {
          ok: false,
          error: {
            code: 'repo_not_found',
            message: 'Repository not found in Orca workspace',
          },
        },
      }),
      null,
    );
  });
});

describe('classifyWorkerStarted', () => {
  it('returns worker_started:true for running/worker_done entries or active terminal probe', () => {
    assert.deepEqual(
      classifyWorkerStarted({ hasDispatchEntry: true, entryStatus: 'running' }),
      { worker_started: true },
    );
    assert.deepEqual(
      classifyWorkerStarted({ hasDispatchEntry: true, entryStatus: 'worker_done' }),
      { worker_started: true },
    );
    assert.deepEqual(
      classifyWorkerStarted({ hasDispatchEntry: false, terminalProbe: { busyHint: true } }),
      { worker_started: true },
    );
    assert.deepEqual(
      classifyWorkerStarted({ hasDispatchEntry: true, terminalProbe: { turns: 2, toolCalls: 0 } }),
      { worker_started: true },
    );
    assert.deepEqual(
      classifyWorkerStarted({ hasDispatchEntry: true, terminalProbe: { turns: 0, toolCalls: 1 } }),
      { worker_started: true },
    );
  });

  it('returns worker_started:false with launch metadata when launch_unknown', () => {
    const launch = { outcome: 'unknown', operationId: 'op_42', retrySafe: true };
    const r1 = classifyWorkerStarted({
      hasDispatchEntry: true,
      entryStatus: 'launch_unknown',
      launchUnknown: launch,
    });
    assert.equal(r1.worker_started, false);
    assert.deepEqual(r1.launch, launch);

    const r2 = classifyWorkerStarted({
      hasDispatchEntry: false,
      launchUnknown: launch,
    });
    assert.equal(r2.worker_started, false);
    assert.deepEqual(r2.launch, launch);
  });

  it('returns worker_started:null with unknown_to_bridge when no dispatch entry exists', () => {
    assert.deepEqual(
      classifyWorkerStarted({ hasDispatchEntry: false }),
      { worker_started: null, reason: 'unknown_to_bridge' },
    );
    assert.deepEqual(
      classifyWorkerStarted({
        hasDispatchEntry: false,
        terminalProbe: { busyHint: false, turns: 0, toolCalls: 0 },
      }),
      { worker_started: null, reason: 'unknown_to_bridge' },
    );
  });
});
