/**
 * Await mailbox summary + next-step hints (pure).
 *
 * Coordinators prefer summary.status over next.action. Classification must
 * fail closed: a runtime-rejected worker_done is never status=worker_done
 * with outcome=succeeded.
 */

import { isTemplateWorkerDone } from './agent-tui.mjs';
import { nextStepForLiveness } from './runtime-guard.mjs';

function pick(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (obj[k] != null && obj[k] !== '') return obj[k];
  }
  return undefined;
}

export function msgType(m) {
  return String(pick(m, 'type', 'messageType', 'kind') || '').toLowerCase();
}

/**
 * Coerce a worker_done payload that may be an object or a JSON string.
 * @param {unknown} raw
 * @returns {object}
 */
export function coercePayload(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === 'object') return raw;
  return {};
}

/**
 * Runtime lifecycle rejection attached to a worker_done message/payload.
 * @param {object|null} msg
 * @returns {{ code: string, reason: string } | null}
 */
export function lifecycleRejectionOf(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const payload = coercePayload(msg.payload);
  const raw = payload._orcaLifecycleRejection || msg._orcaLifecycleRejection;
  if (!raw || typeof raw !== 'object') return null;
  const code = String(raw.code || '').trim() || 'lifecycle_rejected';
  const reason = String(raw.reason || raw.message || raw.code || '').trim()
    || 'Orca rejected this worker_done';
  return { code, reason };
}

export const REJECTED_WORKER_DONE = 'rejected_worker_done';


export function summarizeMessages(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const byType = {};
  for (const m of list) {
    const t = msgType(m) || 'unknown';
    byType[t] = (byType[t] || 0) + 1;
  }
  const done = list.find((m) => msgType(m) === 'worker_done');
  const question = list.find((m) => msgType(m) === 'question');
  const escalation = list.find((m) => msgType(m) === 'escalation');
  const extractDone = (m) => {
    if (!m) return null;
    const payload = coercePayload(m.payload);
    return {
      taskId: pick(m, 'taskId', 'task_id') || pick(payload, 'taskId', 'task_id'),
      dispatchId: pick(m, 'dispatchId', 'dispatch_id') || pick(payload, 'dispatchId', 'dispatch_id'),
      outcome: pick(m, 'outcome') || pick(payload, 'outcome'),
      subject: pick(m, 'subject', 'title'),
      body: pick(m, 'body', 'text', 'content'),
      filesModified: pick(m, 'filesModified', 'files_modified') || pick(payload, 'filesModified', 'files_modified'),
      reportPath: pick(m, 'reportPath', 'report_path') || pick(payload, 'reportPath', 'report_path'),
      id: pick(m, 'id', 'messageId', 'message_id'),
    };
  };

  const extractedDone = extractDone(done);
  const lifecycleRejection = lifecycleRejectionOf(done);
  let primary = 'empty';
  let rejectedWorkerDone = undefined;
  if (done) {
    if (lifecycleRejection) {
      primary = REJECTED_WORKER_DONE;
      rejectedWorkerDone = lifecycleRejection;
      const claimed = extractedDone.outcome || null;
      extractedDone.claimed_outcome = claimed;
      extractedDone.lifecycle_rejection = lifecycleRejection;
      extractedDone.outcome = claimed && claimed !== 'succeeded' ? claimed : 'failed';
    } else if (isTemplateWorkerDone({
      subject: extractedDone?.subject,
      body: extractedDone?.body,
      filesModified: extractedDone?.filesModified,
      payload: done.payload,
    })) {
      primary = 'fake_worker_done';
      rejectedWorkerDone = 'template';
    } else {
      primary = 'worker_done';
    }
  } else if (escalation) primary = 'escalation';
  else if (question) primary = 'question';
  else if (list.length) primary = 'messages';

  return {
    status: primary,
    counts: byType,
    rejected_worker_done: rejectedWorkerDone,
    worker_done: extractedDone,
    question: question
      ? {
          id: pick(question, 'id', 'messageId', 'message_id'),
          subject: pick(question, 'subject', 'title'),
          body: pick(question, 'body', 'text', 'content'),
          dispatchId: pick(question, 'dispatchId', 'dispatch_id'),
        }
      : null,
    escalation: escalation
      ? {
          id: pick(escalation, 'id', 'messageId', 'message_id'),
          subject: pick(escalation, 'subject', 'title'),
          body: pick(escalation, 'body', 'text', 'content'),
          dispatchId: pick(escalation, 'dispatchId', 'dispatch_id'),
        }
      : null,
  };
}

export function nextStepForAwait(summary, { timedOut, deliveryId, livenessInfo = null } = {}) {
  // next.action is a HINT — summary.status wins if they disagree.
  if (summary.status === REJECTED_WORKER_DONE) {
    const rej = summary.rejected_worker_done && typeof summary.rejected_worker_done === 'object'
      ? summary.rejected_worker_done
      : { code: String(summary.rejected_worker_done || 'lifecycle_rejected') };
    return {
      action: 'diagnose_rejected_worker_done',
      detail:
        'summary.status=rejected_worker_done — Orca rejected this worker_done' +
        (rej.code ? ` (${rej.code})` : '') +
        (rej.reason ? `: ${rej.reason}` : '.') +
        ' Do not treat as success. The original worker body remains on summary.worker_done.body.',
      deliveryId: deliveryId || null,
      rejected_worker_done: rej,
      dispatchId: summary.worker_done?.dispatchId || null,
      note: 'next.action is a hint; prefer summary.status if they disagree.',
    };
  }
  if (summary.status === 'fake_worker_done') {
    return {
      action: 'diagnose_fake_worker_done',
      detail:
        'summary.status=fake_worker_done — template or placeholder worker_done rejected. ' +
        'Do not release as success. Inspect the worker tab; treat as a failed agent launch.',
      deliveryId: deliveryId || null,
      rejected_worker_done: summary.rejected_worker_done || 'template',
      note: 'next.action is a hint; prefer summary.status if they disagree.',
    };
  }
  if (summary.status === 'worker_done') {
    return {
      action: 'release',
      detail:
        'summary.status=worker_done (authoritative). Call orca{action:"release",dispatchId,terminalHandle}. ' +
        'Then orca{action:"await",runId,ack:deliveryId,waitMs:0} if more workers remain, else finish. ' +
        'Report outcome+body+filesModified. Inject-path: release may mode=terminal-close (ok).',
      deliveryId: deliveryId || null,
      dispatchId: summary.worker_done?.dispatchId || null,
      note: 'next.action is a hint; prefer summary.status if they disagree.',
    };
  }
  if (summary.status === 'question') {
    const qid = summary.question?.id || '<question.id>';
    return {
      action: 'reply_then_await',
      detail:
        `summary.status=question. Reply: orca{action:"cli",args:["orchestration","reply","--id","${qid}","--body","<answer>","--json"]}, ` +
        'then orca{action:"await",runId,waitMs:45000,ack:deliveryId}.',
      deliveryId: deliveryId || null,
      questionId: summary.question?.id || null,
      reply_argv: ['orchestration', 'reply', '--id', String(qid), '--body', '<answer>', '--json'],
      note: 'next.action is a hint; prefer summary.status if they disagree.',
    };
  }
  if (summary.status === 'escalation') {
    const eid = summary.escalation?.id || '<escalation.id>';
    return {
      action: 'reply_then_ack',
      detail:
        'summary.status=escalation. Reply: orca{action:"cli",args:["orchestration","reply","--id","' +
        eid +
        '","--body","<answer>","--json"]} ' +
        '(bridge dual-routes non-question replies onto dispatch:<id> so the waiting worker unblocks). ' +
        'Then await with ack=deliveryId. Prefer ask for true back-and-forth.',
      deliveryId: deliveryId || null,
      escalationId: summary.escalation?.id || null,
      reply_argv: ['orchestration', 'reply', '--id', String(eid), '--body', '<answer>', '--json'],
      note: 'next.action is a hint; prefer summary.status if they disagree.',
    };
  }
  if (timedOut || summary.status === 'empty') {
    if (livenessInfo && livenessInfo.liveness) {
      return nextStepForLiveness({
        liveness: livenessInfo.liveness,
        emptyWindowsConsecutive: livenessInfo.emptyWindowsConsecutive,
        msSinceActivity: livenessInfo.msSinceActivity,
        deliveryId: null,
      });
    }
    return nextStepForLiveness({ liveness: 'unknown', emptyWindowsConsecutive: 0, deliveryId: null });
  }
  return {
    action: 'process_messages',
    detail: 'Other message types in raw.messages — process, then await with ack=deliveryId.',
    deliveryId: deliveryId || null,
    note: 'next.action is a hint; prefer summary.status if they disagree.',
  };
}

const LAUNCH_UNKNOWN_CODE_RE = /operation_unknown|agent_session_operation_unknown|launch.*unknown/i;
const LAUNCH_UNKNOWN_MSG_RE = /--retry-launch|retry-launch|launchOutcome.{0,12}unknown|launch_outcome.{0,12}unknown/i;
const RETRY_LAUNCH_FLAG_RE = /--retry-launch(?:\s+([A-Za-z0-9:_-]{1,128}))?/i;

/**
 * Shallow-bounded recursive lookup for any matching key in nested envelope objects.
 * @param {unknown} obj
 * @param {string[]} keys
 * @param {number} [maxDepth]
 * @param {WeakSet<object>} [seen]
 */
function findNestedKey(obj, keys, maxDepth = 5, seen = new WeakSet()) {
  if (!obj || typeof obj !== 'object' || maxDepth < 0) return undefined;
  if (seen.has(obj)) return undefined;
  seen.add(obj);
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) {
      const v = obj[k];
      if (v !== undefined && v !== null && v !== '') return v;
    }
  }
  const values = Array.isArray(obj) ? obj : Object.values(obj);
  for (const v of values) {
    if (v && typeof v === 'object') {
      const found = findNestedKey(v, keys, maxDepth - 1, seen);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * Inspect a `describeRun` result for an unknown-outcome worktree/agent launch.
 *
 * Detects unknown-launch when an error code matches
 * `/operation_unknown|agent_session_operation_unknown|launch.*unknown/i`,
 * when a message mentions `retry-launch` / `launchOutcome.*unknown`, or when
 * `launchOutcome` is `'unknown'`.
 *
 * Returns `null` when the failure is not an unknown-launch.
 *
 * @param {object | null | undefined} described
 * @returns {{
 *   outcome: string,
 *   operationId: string | null,
 *   retrySafe: boolean | null,
 *   code: string | null,
 *   message: string | null,
 * } | null}
 */
export function extractLaunchUnknown(described) {
  if (!described || typeof described !== 'object') return null;

  const env = described.envelope && typeof described.envelope === 'object' ? described.envelope : null;
  const envErr = env?.error && typeof env.error === 'object' ? env.error : null;
  const envRes = env?.result && typeof env.result === 'object' ? env.result : null;

  const candidateCodes = [
    envErr?.code,
    envErr?.details?.code,
    env?.code,
    envRes?.errorCode,
    envRes?.code,
    described.errorCode,
    typeof described.error === 'object' ? described.error?.code : null,
  ]
    .filter((v) => v != null && String(v).trim() !== '')
    .map((v) => String(v).trim());

  const candidateMessages = [
    envErr?.message,
    envErr?.detail,
    envErr?.details?.message,
    env?.message,
    envRes?.message,
    typeof described.error === 'string' ? described.error : described.error?.message,
    described.stderr,
    described.stderrTail,
    described.stdout,
  ]
    .filter((v) => v != null && String(v).trim() !== '')
    .map((v) => String(v).trim());

  const rawOutcome =
    findNestedKey(envRes, ['launchOutcome', 'launch_outcome']) ??
    findNestedKey(envErr, ['launchOutcome', 'launch_outcome']) ??
    findNestedKey(env, ['launchOutcome', 'launch_outcome']) ??
    pick(described, 'launchOutcome', 'launch_outcome');
  const launchOutcome = rawOutcome != null ? String(rawOutcome).trim() : null;

  const matchedCode = candidateCodes.find((c) => LAUNCH_UNKNOWN_CODE_RE.test(c)) || null;
  const matchedMessage = candidateMessages.find((m) => LAUNCH_UNKNOWN_MSG_RE.test(m)) || null;
  const outcomeUnknown = Boolean(launchOutcome && launchOutcome.toLowerCase() === 'unknown');

  if (!matchedCode && !matchedMessage && !outcomeUnknown) {
    return null;
  }

  let operationId =
    findNestedKey(envRes, ['operationId', 'operation_id']) ??
    findNestedKey(envErr, ['operationId', 'operation_id']) ??
    findNestedKey(env, ['operationId', 'operation_id']) ??
    pick(described, 'operationId', 'operation_id') ??
    null;

  if (operationId != null) {
    operationId = String(operationId).trim() || null;
  }

  const allText = candidateMessages.join('\n');
  const retryFlagMatch = allText.match(RETRY_LAUNCH_FLAG_RE);
  if (!operationId && retryFlagMatch && retryFlagMatch[1]) {
    operationId = retryFlagMatch[1];
  }

  const rawRetrySafe =
    findNestedKey(envRes, ['retrySafe', 'retry_safe']) ??
    findNestedKey(envErr, ['retrySafe', 'retry_safe']) ??
    findNestedKey(env, ['retrySafe', 'retry_safe']) ??
    (typeof described.retrySafe === 'boolean' ? described.retrySafe : undefined);

  let retrySafe = null;
  if (typeof rawRetrySafe === 'boolean') {
    retrySafe = rawRetrySafe;
  } else if (retryFlagMatch) {
    retrySafe = true;
  }

  return {
    outcome: launchOutcome || 'unknown',
    operationId,
    retrySafe,
    code: matchedCode || candidateCodes[0] || null,
    message: matchedMessage || candidateMessages[0] || null,
  };
}

/**
 * Three-way honest classification of whether a worker actually started on an
 * empty `await` window.
 *
 * - `{ worker_started: true }` when registry status is `running`/`worker_done`
 *   or terminal probe shows activity (`busyHint` / `turns > 0` / `toolCalls > 0`).
 * - `{ worker_started: false, launch: { ... } }` when `entryStatus` is
 *   `launch_unknown` or `launchUnknown` metadata is present.
 * - `{ worker_started: null, reason: 'unknown_to_bridge' }` when there is no
 *   dispatch entry for the run at all.
 *
 * @param {{
 *   hasDispatchEntry?: boolean,
 *   entryStatus?: string | null,
 *   terminalProbe?: { busyHint?: boolean, turns?: number | null, toolCalls?: number | null } | null,
 *   launchUnknown?: object | null,
 * }} [p]
 */
export function classifyWorkerStarted({
  hasDispatchEntry = false,
  entryStatus = null,
  terminalProbe = null,
  launchUnknown = null,
} = {}) {
  const status = String(entryStatus || '').trim().toLowerCase();
  const probeActive = Boolean(
    terminalProbe &&
      (terminalProbe.busyHint === true ||
        Number(terminalProbe.turns) > 0 ||
        Number(terminalProbe.toolCalls) > 0),
  );

  if (status === 'running' || status === 'worker_done' || probeActive) {
    return { worker_started: true };
  }

  if (status === 'launch_unknown' || launchUnknown) {
    return {
      worker_started: false,
      launch: launchUnknown && typeof launchUnknown === 'object'
        ? { ...launchUnknown }
        : { outcome: 'unknown', operationId: null, retrySafe: null },
    };
  }

  if (!hasDispatchEntry) {
    return { worker_started: null, reason: 'unknown_to_bridge' };
  }

  return { worker_started: null, reason: 'unknown_to_bridge' };
}
