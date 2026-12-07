/**
 * Outbound webhook delivery for worker terminal events (orca-mcp 0.3.10+).
 *
 * Pure helpers + injectable fetch/clock/logger so unit tests run without
 * process globals or network access. Zero runtime dependencies.
 *
 * Security / logging invariants:
 * - Never log or return the raw ORCA_BRIDGE_WEBHOOK_URL or ORCA_BRIDGE_WEBHOOK_SECRET.
 * - Health output only exposes configured status + a masked URL (scheme + host + prefix).
 * - Delivery from the await lifecycle is strictly fire-and-forget (non-blocking),
 *   with a short timeout (5s) and at most 1 retry; failures log to stderr only and
 *   never fail a run or block release.
 */

import { createHmac } from 'node:crypto';
import { URL } from 'node:url';
import { msgType, REJECTED_WORKER_DONE } from './await-summary.mjs';

export const WEBHOOK_TIMEOUT_MS = 5_000;
export const WEBHOOK_MAX_RETRIES = 1;
export const WEBHOOK_RETRY_DELAY_MS = 500;
export const WEBHOOK_DEDUPE_MAX = 2_000;
export const WEBHOOK_SIGNATURE_HEADER = 'X-Orca-Signature';
export const WEBHOOK_TIMESTAMP_HEADER = 'X-Orca-Timestamp';

/**
 * Mask a webhook URL so health/diagnostics never reveal the full URL,
 * credentials, query string, or secret path segments.
 *
 * Format: `<scheme>//<host><short-path-prefix>***`
 *
 * @param {unknown} rawUrl
 * @returns {string | null}
 */
export function maskWebhookUrl(rawUrl) {
  if (rawUrl == null) return null;
  const text = String(rawUrl).trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const pathname = parsed.pathname || '/';
  let maskedPath;
  if (pathname.length > 4) {
    maskedPath = `${pathname.slice(0, 4)}***`;
  } else if (pathname.length > 2) {
    maskedPath = `${pathname.slice(0, 2)}***`;
  } else {
    maskedPath = '/***';
  }
  return `${parsed.protocol}//${parsed.host}${maskedPath}`;
}

/**
 * Resolve webhook configuration from environment variables.
 *
 * - `ORCA_BRIDGE_WEBHOOK_URL` — unset/empty disables webhooks completely.
 * - `ORCA_BRIDGE_WEBHOOK_SECRET` — optional HMAC-SHA256 signing secret.
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
export function resolveWebhookConfig(env = process.env) {
  const e = env || {};
  const rawUrl = e.ORCA_BRIDGE_WEBHOOK_URL != null ? String(e.ORCA_BRIDGE_WEBHOOK_URL).trim() : '';
  const rawSecret = e.ORCA_BRIDGE_WEBHOOK_SECRET != null ? String(e.ORCA_BRIDGE_WEBHOOK_SECRET).trim() : '';
  const secret = rawSecret || null;

  if (!rawUrl) {
    return {
      configured: false,
      url: null,
      secret,
      maskedUrl: null,
      invalid: false,
    };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      configured: false,
      url: null,
      secret,
      maskedUrl: null,
      invalid: true,
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      configured: false,
      url: null,
      secret,
      maskedUrl: null,
      invalid: true,
    };
  }

  return {
    configured: true,
    url: parsed.href,
    secret,
    maskedUrl: maskWebhookUrl(parsed.href),
    invalid: false,
  };
}

/**
 * Safe webhook status snapshot for action=health (compact + verbose).
 * Never exposes the full URL or the secret.
 *
 * @param {ReturnType<typeof resolveWebhookConfig> | null | undefined} config
 */
export function webhookHealth(config) {
  if (!config || !config.configured) {
    return config?.invalid
      ? { configured: false, invalid: true }
      : { configured: false };
  }
  return {
    configured: true,
    url: config.maskedUrl,
    signed: Boolean(config.secret),
  };
}

/**
 * Compute HMAC-SHA256 signature over the raw JSON request body.
 * Format: `sha256=<lowercase-hex>`.
 *
 * @param {string} rawBody
 * @param {string} secret
 * @returns {string}
 */
export function signWebhookPayload(rawBody, secret) {
  const hex = createHmac('sha256', String(secret))
    .update(String(rawBody), 'utf8')
    .digest('hex');
  return `sha256=${hex}`;
}

/**
 * Build outbound HTTP headers for a webhook POST.
 * Always sets `Content-Type` and `X-Orca-Timestamp` (Unix epoch seconds).
 * Sets `X-Orca-Signature` when `secret` is non-empty.
 *
 * @param {{
 *   rawBody: string,
 *   secret?: string | null,
 *   timestamp?: string | number | null,
 *   now?: () => number,
 * }} p
 */
export function buildWebhookHeaders({
  rawBody,
  secret = null,
  timestamp = null,
  now = () => Date.now(),
}) {
  const ts =
    timestamp != null && String(timestamp).trim() !== ''
      ? String(timestamp).trim()
      : String(Math.floor(now() / 1000));
  /** @type {Record<string, string>} */
  const headers = {
    'Content-Type': 'application/json',
    [WEBHOOK_TIMESTAMP_HEADER]: ts,
  };
  if (secret != null && String(secret) !== '') {
    headers[WEBHOOK_SIGNATURE_HEADER] = signWebhookPayload(rawBody, String(secret));
  }
  return headers;
}

function pickStr(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of keys) {
    if (obj[k] != null && String(obj[k]).trim() !== '') return String(obj[k]);
  }
  return null;
}

function coerceObj(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function extractMessageTimestamp(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const payload = coerceObj(msg.payload);
  return (
    pickStr(msg, 'worker_done_at', 'workerDoneAt', 'createdAt', 'created_at', 'timestamp', 'ts') ||
    pickStr(payload, 'worker_done_at', 'workerDoneAt', 'createdAt', 'created_at', 'timestamp', 'ts') ||
    null
  );
}

/**
 * Build a webhook JSON payload from an `await` summary.
 *
 * Fires on:
 * - `worker_done` (or `worker_failed` when `outcome === 'failed'`)
 * - `question`
 * - `escalation`
 *
 * Never fires on `rejected_worker_done`, `fake_worker_done`, `empty`,
 * `foreign_only`, or generic `messages`.
 *
 * @param {{
 *   summary?: object | null,
 *   runId?: string | null,
 *   messages?: Array<object>,
 *   now?: () => string,
 * }} p
 * @returns {{
 *   event: string,
 *   run_id: string | null,
 *   task_id: string | null,
 *   dispatch_id: string | null,
 *   outcome: string | null,
 *   subject: string | null,
 *   body: string | null,
 *   worker_done_at: string,
 * } | null}
 */
export function buildWebhookPayload({
  summary = null,
  runId = null,
  messages = [],
  now = () => new Date().toISOString(),
} = {}) {
  if (!summary || typeof summary !== 'object') return null;
  const status = String(summary.status || '').trim().toLowerCase();

  // Fail closed on non-terminal or rejected/fake deliveries.
  if (status === REJECTED_WORKER_DONE || status === 'fake_worker_done') {
    return null;
  }

  const normalizedRunId = runId != null && String(runId).trim() !== '' ? String(runId).trim() : null;
  const list = Array.isArray(messages) ? messages : [];

  if (status === 'worker_done') {
    const wd = summary.worker_done;
    if (!wd || typeof wd !== 'object') return null;
    const rawMsg = list.find((m) => msgType(m) === 'worker_done') || null;
    const outcome = wd.outcome != null && String(wd.outcome).trim() !== '' ? String(wd.outcome) : null;
    const isFailed = outcome != null && outcome.trim().toLowerCase() === 'failed';
    return {
      event: isFailed ? 'worker_failed' : 'worker_done',
      run_id: normalizedRunId,
      task_id: wd.taskId != null && String(wd.taskId).trim() !== '' ? String(wd.taskId) : null,
      dispatch_id: wd.dispatchId != null && String(wd.dispatchId).trim() !== '' ? String(wd.dispatchId) : null,
      outcome,
      subject: wd.subject != null ? String(wd.subject) : null,
      body: wd.body != null ? String(wd.body) : null,
      worker_done_at: extractMessageTimestamp(rawMsg) || now(),
    };
  }

  if (status === 'question') {
    const q = summary.question;
    if (!q || typeof q !== 'object') return null;
    const rawMsg = list.find((m) => msgType(m) === 'question') || null;
    const rawPayload = coerceObj(rawMsg?.payload);
    const taskId =
      pickStr(rawMsg, 'taskId', 'task_id') ||
      pickStr(rawPayload, 'taskId', 'task_id') ||
      null;
    return {
      event: 'question',
      run_id: normalizedRunId,
      task_id: taskId,
      dispatch_id: q.dispatchId != null && String(q.dispatchId).trim() !== '' ? String(q.dispatchId) : null,
      outcome: null,
      subject: q.subject != null ? String(q.subject) : null,
      body: q.body != null ? String(q.body) : null,
      worker_done_at: extractMessageTimestamp(rawMsg) || now(),
    };
  }

  if (status === 'escalation') {
    const esc = summary.escalation;
    if (!esc || typeof esc !== 'object') return null;
    const rawMsg = list.find((m) => msgType(m) === 'escalation') || null;
    const rawPayload = coerceObj(rawMsg?.payload);
    const taskId =
      pickStr(rawMsg, 'taskId', 'task_id') ||
      pickStr(rawPayload, 'taskId', 'task_id') ||
      null;
    return {
      event: 'escalation',
      run_id: normalizedRunId,
      task_id: taskId,
      dispatch_id: esc.dispatchId != null && String(esc.dispatchId).trim() !== '' ? String(esc.dispatchId) : null,
      outcome: null,
      subject: esc.subject != null ? String(esc.subject) : null,
      body: esc.body != null ? String(esc.body) : null,
      worker_done_at: extractMessageTimestamp(rawMsg) || now(),
    };
  }

  return null;
}

/**
 * Build synthetic payload for `action="webhook-test"`.
 *
 * @param {{ version?: string | null, now?: () => string }} [opts]
 */
export function buildTestWebhookPayload({
  version = null,
  now = () => new Date().toISOString(),
} = {}) {
  return {
    event: 'webhook_test',
    run_id: null,
    task_id: null,
    dispatch_id: null,
    outcome: 'ok',
    subject: 'orca-mcp webhook test',
    body: version ? `Test webhook event from orca-mcp v${version}` : 'Test webhook event from orca-mcp',
    worker_done_at: now(),
  };
}

/**
 * Strip configured URL, secret, and any raw http(s) URLs from an error description
 * so webhook logs and tool responses never leak secrets or target URLs.
 *
 * @param {unknown} err
 * @param {{ url?: string | null, secret?: string | null } | null} [config]
 * @returns {string}
 */
export function sanitizeWebhookError(err, config = null) {
  let msg = '';
  if (err && typeof err === 'object') {
    const name = err.name && err.name !== 'Error' ? `${err.name}: ` : '';
    const code = err.cause?.code || err.code;
    const base = err.message || String(err);
    msg = code && !String(base).includes(String(code)) ? `${name}${base} (${code})` : `${name}${base}`;
  } else {
    msg = String(err || 'unknown error');
  }
  if (config?.secret) {
    msg = msg.split(String(config.secret)).join('[REDACTED]');
  }
  if (config?.url) {
    msg = msg.split(String(config.url)).join('[REDACTED_URL]');
  }
  msg = msg.replace(/https?:\/\/[^\s"'<>]+/gi, '[REDACTED_URL]');
  return msg.replace(/\s+/g, ' ').trim().slice(0, 200) || 'webhook error';
}

function isRetryableStatus(status) {
  if (status == null) return true;
  return status === 408 || status === 429 || status >= 500;
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

/**
 * Deliver a single webhook event via HTTP POST with timeout and at most `maxRetries` retries.
 * Does NOT throw; returns a structured delivery result with sanitized error text.
 *
 * @param {object} payload
 * @param {ReturnType<typeof resolveWebhookConfig>} config
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   maxRetries?: number,
 *   retryDelayMs?: number,
 *   now?: () => number,
 *   timestamp?: string | number | null,
 * }} [opts]
 */
export async function deliverWebhook(payload, config, opts = {}) {
  const event = payload?.event ?? null;
  if (!config || !config.configured || !config.url) {
    return {
      ok: false,
      skipped: true,
      reason: config?.invalid ? 'invalid_url' : 'not_configured',
      status: null,
      error: null,
      attempts: 0,
      event,
    };
  }

  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : WEBHOOK_TIMEOUT_MS;
  const maxRetries = Number.isFinite(opts.maxRetries) && opts.maxRetries >= 0
    ? Math.min(Math.floor(opts.maxRetries), WEBHOOK_MAX_RETRIES)
    : WEBHOOK_MAX_RETRIES;
  const retryDelayMs = Number.isFinite(opts.retryDelayMs) && opts.retryDelayMs >= 0
    ? opts.retryDelayMs
    : WEBHOOK_RETRY_DELAY_MS;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();

  const rawBody = JSON.stringify(payload);
  let lastStatus = null;
  let lastError = null;
  let attempts = 0;

  for (let attempt = 1; attempt <= 1 + maxRetries; attempt++) {
    attempts = attempt;
    const headers = buildWebhookHeaders({
      rawBody,
      secret: config.secret,
      timestamp: opts.timestamp ?? null,
      now,
    });
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const res = await fetchImpl(config.url, {
        method: 'POST',
        headers,
        body: rawBody,
        signal,
      });
      // Drain/cancel body to avoid holding sockets open in undici.
      if (res && res.body && typeof res.body.cancel === 'function') {
        try { await res.body.cancel(); } catch { /* ignore */ }
      }
      if (res && res.ok) {
        return {
          ok: true,
          skipped: false,
          status: res.status,
          error: null,
          attempts,
          event,
        };
      }
      lastStatus = typeof res?.status === 'number' ? res.status : null;
      lastError = lastStatus != null ? `HTTP ${lastStatus}` : 'webhook response not ok';
      if (!isRetryableStatus(lastStatus) || attempt > maxRetries) {
        break;
      }
    } catch (err) {
      lastStatus = null;
      lastError = sanitizeWebhookError(err, config);
      if (attempt > maxRetries) {
        break;
      }
    }
    if (retryDelayMs > 0) {
      await sleep(retryDelayMs);
    }
  }

  return {
    ok: false,
    skipped: false,
    status: lastStatus,
    error: lastError || 'webhook delivery failed',
    attempts,
    event,
  };
}

/**
 * Create a stateful webhook notifier bound to a resolved config.
 *
 * Maintains a bounded dedupe set keyed by delivery id (with message id fallback)
 * so repeated `await` calls for the same terminal delivery never double-fire.
 *
 * @param {{
 *   config?: ReturnType<typeof resolveWebhookConfig>,
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   maxRetries?: number,
 *   retryDelayMs?: number,
 *   maxDedupe?: number,
 *   now?: () => number,
 *   nowIso?: () => string,
 *   logError?: (line: string) => void,
 * }} [opts]
 */
export function createWebhookNotifier(opts = {}) {
  const config = opts.config || resolveWebhookConfig(opts.env || process.env);
  const maxDedupe = Number.isFinite(opts.maxDedupe) && opts.maxDedupe > 0 ? opts.maxDedupe : WEBHOOK_DEDUPE_MAX;
  const logError = typeof opts.logError === 'function' ? opts.logError : (line) => console.error(line);
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const nowIso = typeof opts.nowIso === 'function' ? opts.nowIso : () => new Date(now()).toISOString();

  /** @type {Set<string>} */
  const seenDeliveries = new Set();

  function rememberDedupeKey(key) {
    if (!key) return;
    if (seenDeliveries.size >= maxDedupe) {
      const oldest = seenDeliveries.values().next().value;
      if (oldest !== undefined) seenDeliveries.delete(oldest);
    }
    seenDeliveries.add(key);
  }

  function resolveDedupeKey(deliveryId, summary) {
    if (deliveryId != null && String(deliveryId).trim() !== '') {
      return `delivery:${String(deliveryId).trim()}`;
    }
    const msgId =
      summary?.worker_done?.id ??
      summary?.question?.id ??
      summary?.escalation?.id ??
      null;
    if (msgId != null && String(msgId).trim() !== '') {
      return `msg:${String(msgId).trim()}`;
    }
    return null;
  }

  /**
   * Non-blocking, fire-and-forget dispatch from the `await` handler.
   * Never throws and never returns a promise the caller must await.
   */
  function notifyFromAwait({ summary, runId = null, deliveryId = null, messages = [] } = {}) {
    if (!config.configured || !config.url) {
      return { fired: false, reason: config.invalid ? 'invalid_url' : 'not_configured' };
    }
    const payload = buildWebhookPayload({ summary, runId, messages, now: nowIso });
    if (!payload) {
      return { fired: false, reason: 'not_terminal' };
    }
    const dedupeKey = resolveDedupeKey(deliveryId, summary);
    if (dedupeKey && seenDeliveries.has(dedupeKey)) {
      return {
        fired: false,
        reason: 'duplicate_delivery',
        dedupeKey,
        event: payload.event,
      };
    }
    if (dedupeKey) rememberDedupeKey(dedupeKey);

    const promise = Promise.resolve()
      .then(() =>
        deliverWebhook(payload, config, {
          fetchImpl: opts.fetchImpl,
          timeoutMs: opts.timeoutMs,
          maxRetries: opts.maxRetries,
          retryDelayMs: opts.retryDelayMs,
          now,
        }),
      )
      .then((result) => {
        if (!result.ok && !result.skipped) {
          logError(
            `${new Date().toISOString()} [orca-bridge] webhook delivery failed ` +
              `event=${payload.event} attempts=${result.attempts} status=${result.status ?? 'none'} ` +
              `error=${sanitizeWebhookError(result.error, config)}`,
          );
        }
        return result;
      })
      .catch((err) => {
        const safe = sanitizeWebhookError(err, config);
        logError(`${new Date().toISOString()} [orca-bridge] webhook delivery error event=${payload.event} error=${safe}`);
        return {
          ok: false,
          skipped: false,
          status: null,
          error: safe,
          attempts: 1,
          event: payload.event,
        };
      });

    return {
      fired: true,
      event: payload.event,
      dedupeKey,
      payload,
      promise,
    };
  }

  /**
   * Synchronous-response test action (`action="webhook-test"`).
   * Returns a structured error (never fake success) when webhook URL is not configured.
   */
  async function test({ version = null } = {}) {
    if (!config.configured || !config.url) {
      return {
        ok: false,
        error: config.invalid ? 'webhook_url_invalid' : 'webhook_not_configured',
        detail: config.invalid
          ? 'ORCA_BRIDGE_WEBHOOK_URL is set but invalid (must be a valid http or https URL).'
          : 'ORCA_BRIDGE_WEBHOOK_URL is not configured. Set ORCA_BRIDGE_WEBHOOK_URL (and optionally ORCA_BRIDGE_WEBHOOK_SECRET) and restart the bridge.',
        webhook: webhookHealth(config),
      };
    }
    const payload = buildTestWebhookPayload({ version, now: nowIso });
    const result = await deliverWebhook(payload, config, {
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.timeoutMs,
      maxRetries: opts.maxRetries,
      retryDelayMs: opts.retryDelayMs,
      now,
    });
    if (result.ok) {
      return {
        ok: true,
        event: payload.event,
        status: result.status,
        attempts: result.attempts,
        signed: Boolean(config.secret),
        webhook: webhookHealth(config),
      };
    }
    return {
      ok: false,
      error: 'webhook_delivery_failed',
      event: payload.event,
      status: result.status,
      attempts: result.attempts,
      detail: sanitizeWebhookError(result.error, config),
      signed: Boolean(config.secret),
      webhook: webhookHealth(config),
    };
  }

  return {
    config,
    health: () => webhookHealth(config),
    notifyFromAwait,
    test,
    /** Exposed for diagnostics/tests only. */
    seenCount: () => seenDeliveries.size,
  };
}
