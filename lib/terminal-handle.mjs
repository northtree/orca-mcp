/**
 * Terminal-handle extraction for Orca CLI result envelopes.
 *
 * `worktree create --agent` / `terminal create` have returned the launched
 * agent terminal under several shapes across Orca versions:
 *   - `result.agentTerminalHandle`
 *   - `result.startupTerminal.handle`
 *   - `result.handle` / `result.terminal.handle`
 *   - `result.launch.outcome.handle` with `result.launch.outcome.kind === 'terminal'`
 *     (observed live 2026-12-07: `orca worktree create --agent codex …` returns
 *     `launch: { outcome: { kind: 'terminal', handle: 'term_…', paneKey: '…' } }`;
 *     the bridge previously only checked the first three shapes, so dispatch
 *     failed at stage `place-agent` with "no agent terminal handle after
 *     create" even though Codex was already running in the new worktree.)
 *
 * Pure function — no process I/O at import time. Earlier shapes keep
 * precedence so existing envelopes keep resolving exactly as before.
 *
 * @param {unknown} result — `envelope.result` of a worktree/terminal create call
 * @returns {string} terminal handle, or `''` when none is present
 */
export function pickTerminalHandle(result) {
  if (!result || typeof result !== 'object') return '';
  const pickFrom = (obj, key) => {
    if (!obj || typeof obj !== 'object') return undefined;
    const v = obj[key];
    return v != null && v !== '' ? v : undefined;
  };
  const launchOutcome = result.launch && typeof result.launch === 'object'
    ? result.launch.outcome
    : undefined;
  return (
    pickFrom(result, 'agentTerminalHandle') ||
    pickFrom(result.startupTerminal, 'handle') ||
    pickFrom(result, 'handle') ||
    pickFrom(result.terminal, 'handle') ||
    (String(pickFrom(launchOutcome, 'kind') || '').toLowerCase() === 'terminal'
      ? pickFrom(launchOutcome, 'handle')
      : undefined) ||
    ''
  );
}
