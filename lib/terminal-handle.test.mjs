import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pickTerminalHandle } from './terminal-handle.mjs';

describe('pickTerminalHandle', () => {
  it('extracts launch.outcome.handle when kind is terminal (live 2026-12-07 shape)', () => {
    const result = {
      worktree: {
        id: '75dd1821-4ce3-4552-bb44-1e6a189d8de2::/Users/northtree/orca/workspaces/hanzi-app/ha-mxck5b4c-2055',
        path: '/Users/northtree/orca/workspaces/hanzi-app/ha-mxck5b4c-2055',
      },
      launch: {
        outcome: {
          kind: 'terminal',
          handle: 'term_fc43ce73-d170-4d3e-bd8c-ee035975d23e',
          paneKey: '99ceb51d-063b-4c86-af41-7f0d59d7a1e2:a86c4d62-b80d-477f-95e4-014d94eaa6ea',
        },
        worktreeId: '75dd1821-4ce3-4552-bb44-1e6a189d8de2::/Users/northtree/orca/workspaces/hanzi-app/ha-mxck5b4c-2055',
      },
    };
    assert.equal(
      pickTerminalHandle(result),
      'term_fc43ce73-d170-4d3e-bd8c-ee035975d23e',
    );
  });

  it('keeps legacy shapes working (agentTerminalHandle, startupTerminal, handle, terminal.handle)', () => {
    assert.equal(pickTerminalHandle({ agentTerminalHandle: 'term_a' }), 'term_a');
    assert.equal(pickTerminalHandle({ startupTerminal: { handle: 'term_b' } }), 'term_b');
    assert.equal(pickTerminalHandle({ handle: 'term_c' }), 'term_c');
    assert.equal(pickTerminalHandle({ terminal: { handle: 'term_d' } }), 'term_d');
  });

  it('prefers legacy shapes over launch.outcome.handle', () => {
    assert.equal(
      pickTerminalHandle({
        handle: 'term_legacy',
        launch: { outcome: { kind: 'terminal', handle: 'term_new' } },
      }),
      'term_legacy',
    );
  });

  it('ignores launch.outcome.handle when kind is not terminal', () => {
    assert.equal(
      pickTerminalHandle({
        launch: { outcome: { kind: 'unknown', handle: 'term_x' } },
      }),
      '',
    );
    assert.equal(
      pickTerminalHandle({ launch: { outcome: { handle: 'term_y' } } }),
      '',
    );
  });

  it('returns empty string for null, non-object, and handle-less results', () => {
    assert.equal(pickTerminalHandle(null), '');
    assert.equal(pickTerminalHandle(undefined), '');
    assert.equal(pickTerminalHandle('term_z'), '');
    assert.equal(pickTerminalHandle({}), '');
    assert.equal(pickTerminalHandle({ launch: { outcome: { kind: 'terminal' } } }), '');
    assert.equal(pickTerminalHandle({ launch: { outcome: { kind: 'terminal', handle: '' } } }), '');
  });
});
