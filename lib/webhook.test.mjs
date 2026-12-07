import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import {
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  maskWebhookUrl,
  resolveWebhookConfig,
  webhookHealth,
  signWebhookPayload,
  buildWebhookHeaders,
  buildWebhookPayload,
  buildTestWebhookPayload,
  sanitizeWebhookError,
  deliverWebhook,
  createWebhookNotifier,
} from './webhook.mjs';
import { summarizeMessages } from './await-summary.mjs';

// ---------------------------------------------------------------------------
// Config resolution & URL masking
// ---------------------------------------------------------------------------

describe('resolveWebhookConfig & maskWebhookUrl', () => {
  it('disables webhooks when ORCA_BRIDGE_WEBHOOK_URL is unset or blank', () => {
    const cfg1 = resolveWebhookConfig({});
    assert.equal(cfg1.configured, false);
    assert.equal(cfg1.url, null);
    assert.equal(cfg1.maskedUrl, null);
    assert.equal(cfg1.invalid, false);
    assert.deepEqual(webhookHealth(cfg1), { configured: false });

    const cfg2 = resolveWebhookConfig({ ORCA_BRIDGE_WEBHOOK_URL: '   ' });
    assert.equal(cfg2.configured, false);
    assert.equal(cfg2.invalid, false);
  });

  it('rejects invalid or non-http(s) URLs without echoing them', () => {
    const bad1 = resolveWebhookConfig({ ORCA_BRIDGE_WEBHOOK_URL: 'not-a-url-secret-slug' });
    assert.equal(bad1.configured, false);
    assert.equal(bad1.invalid, true);
    assert.deepEqual(webhookHealth(bad1), { configured: false, invalid: true });

    const bad2 = resolveWebhookConfig({ ORCA_BRIDGE_WEBHOOK_URL: 'ftp://example.com/hook' });
    assert.equal(bad2.configured, false);
    assert.equal(bad2.invalid, true);
  });

  it('masks URL to scheme + host + short path prefix, stripping userinfo/query/hash/secret', () => {
    const raw = 'https://user:pass@relay.example.com:8443/webhooks/super-secret-path-999?token=abc#frag';
    const masked = maskWebhookUrl(raw);
    assert.equal(masked, 'https://relay.example.com:8443/web***');
    assert.notEqual(masked, raw);
    assert.equal(masked.includes('user'), false);
    assert.equal(masked.includes('pass'), false);
    assert.equal(masked.includes('super-secret-path-999'), false);
    assert.equal(masked.includes('token=abc'), false);
    assert.equal(masked.includes('frag'), false);

    assert.equal(maskWebhookUrl('https://hooks.example.com/a'), 'https://hooks.example.com/***');
    assert.equal(maskWebhookUrl('https://hooks.example.com/ab'), 'https://hooks.example.com/a***');
    assert.equal(maskWebhookUrl('https://hooks.example.com/'), 'https://hooks.example.com/***');
    assert.equal(maskWebhookUrl('http://127.0.0.1:9999/orca-hook'), 'http://127.0.0.1:9999/orc***');
  });

  it('webhookHealth exposes configured + masked URL + signed flag, never raw URL or secret', () => {
    const secret = 'whsec_very_secret_signing_key_12345';
    const rawUrl = 'https://relay.example.com/hooks/private-channel-xyz';
    const cfg = resolveWebhookConfig({
      ORCA_BRIDGE_WEBHOOK_URL: rawUrl,
      ORCA_BRIDGE_WEBHOOK_SECRET: secret,
    });
    assert.equal(cfg.configured, true);
    assert.equal(cfg.url, rawUrl);
    assert.equal(cfg.secret, secret);

    const h = webhookHealth(cfg);
    assert.deepEqual(h, {
      configured: true,
      url: 'https://relay.example.com/hoo***',
      signed: true,
    });
    const serialized = JSON.stringify(h);
    assert.equal(serialized.includes(rawUrl), false);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes('private-channel-xyz'), false);
  });
});

// ---------------------------------------------------------------------------
// HMAC-SHA256 signing (known vector + header construction)
// ---------------------------------------------------------------------------

describe('signWebhookPayload & buildWebhookHeaders', () => {
  it('matches RFC 4231 test case 2 HMAC-SHA256 vector', () => {
    // RFC 4231 §4.3 Test Case 2: key = "Jefe", data = "what do ya want for nothing?"
    const sig = signWebhookPayload('what do ya want for nothing?', 'Jefe');
    assert.equal(
      sig,
      'sha256=5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
  });

  it('signs raw JSON body deterministically and sets X-Orca-Signature + X-Orca-Timestamp', () => {
    const rawBody = JSON.stringify({ event: 'worker_done', run_id: 'run_1' });
    const secret = 'test-webhook-secret-xyz';
    const expected =
      'sha256=' + createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');

    const headers = buildWebhookHeaders({
      rawBody,
      secret,
      now: () => 1_796_642_608_123,
    });
    assert.equal(headers['Content-Type'], 'application/json');
    assert.equal(headers[WEBHOOK_TIMESTAMP_HEADER], '1796642608');
    assert.equal(headers[WEBHOOK_SIGNATURE_HEADER], expected);
  });

  it('omits X-Orca-Signature when secret is unset, while still sending X-Orca-Timestamp', () => {
    const headers = buildWebhookHeaders({
      rawBody: '{"event":"worker_done"}',
      secret: null,
      now: () => 1_796_642_608_000,
    });
    assert.equal(headers['Content-Type'], 'application/json');
    assert.equal(headers[WEBHOOK_TIMESTAMP_HEADER], '1796642608');
    assert.equal(WEBHOOK_SIGNATURE_HEADER in headers, false);
  });
});

// ---------------------------------------------------------------------------
// Payload shape & terminal-state filtering
// ---------------------------------------------------------------------------

describe('buildWebhookPayload', () => {
  const fixedNow = () => '2026-12-07T12:00:00.000Z';

  it('builds worker_done payload with all required fields', () => {
    const messages = [
      {
        id: 'msg_1',
        type: 'worker_done',
        taskId: 'task_42',
        dispatchId: 'disp_99',
        outcome: 'succeeded',
        subject: 'Implemented webhook',
        body: 'All tests passing.',
        createdAt: '2026-12-07T11:59:55.000Z',
      },
    ];
    const summary = summarizeMessages(messages);
    const payload = buildWebhookPayload({ summary, runId: 'run_7', messages, now: fixedNow });

    assert.deepEqual(payload, {
      event: 'worker_done',
      run_id: 'run_7',
      task_id: 'task_42',
      dispatch_id: 'disp_99',
      outcome: 'succeeded',
      subject: 'Implemented webhook',
      body: 'All tests passing.',
      worker_done_at: '2026-12-07T11:59:55.000Z',
    });
  });

  it('maps worker_done with outcome=failed to event=worker_failed', () => {
    const messages = [
      {
        id: 'msg_2',
        type: 'worker_done',
        taskId: 'task_43',
        dispatchId: 'disp_100',
        outcome: 'failed',
        subject: 'Build failed',
        body: 'Compiler exited 1.',
      },
    ];
    const summary = summarizeMessages(messages);
    const payload = buildWebhookPayload({ summary, runId: 'run_8', messages, now: fixedNow });

    assert.equal(payload.event, 'worker_failed');
    assert.equal(payload.outcome, 'failed');
    assert.equal(payload.run_id, 'run_8');
    assert.equal(payload.task_id, 'task_43');
    assert.equal(payload.dispatch_id, 'disp_100');
    assert.equal(payload.worker_done_at, '2026-12-07T12:00:00.000Z');
  });

  it('builds question and escalation payloads', () => {
    const qMsgs = [
      {
        id: 'msg_q1',
        type: 'question',
        taskId: 'task_q',
        dispatchId: 'disp_q',
        subject: 'Need API key?',
        body: 'Should I stub the remote call?',
      },
    ];
    const qSummary = summarizeMessages(qMsgs);
    const qPayload = buildWebhookPayload({ summary: qSummary, runId: 'run_q', messages: qMsgs, now: fixedNow });
    assert.deepEqual(qPayload, {
      event: 'question',
      run_id: 'run_q',
      task_id: 'task_q',
      dispatch_id: 'disp_q',
      outcome: null,
      subject: 'Need API key?',
      body: 'Should I stub the remote call?',
      worker_done_at: '2026-12-07T12:00:00.000Z',
    });

    const eMsgs = [
      {
        id: 'msg_e1',
        type: 'escalation',
        dispatchId: 'disp_e',
        subject: 'Blocked on schema',
        body: 'Migration conflict detected.',
      },
    ];
    const eSummary = summarizeMessages(eMsgs);
    const ePayload = buildWebhookPayload({ summary: eSummary, runId: 'run_e', messages: eMsgs, now: fixedNow });
    assert.deepEqual(ePayload, {
      event: 'escalation',
      run_id: 'run_e',
      task_id: null,
      dispatch_id: 'disp_e',
      outcome: null,
      subject: 'Blocked on schema',
      body: 'Migration conflict detected.',
      worker_done_at: '2026-12-07T12:00:00.000Z',
    });
  });

  it('returns null for rejected_worker_done, fake_worker_done, empty, and generic messages', () => {
    const rejectedMsgs = [
      {
        id: 'msg_rej',
        type: 'worker_done',
        taskId: 'task_1',
        dispatchId: 'disp_1',
        outcome: 'succeeded',
        subject: 'Claimed done',
        body: 'Done.',
        payload: {
          _orcaLifecycleRejection: {
            code: 'uncommitted_changes',
            reason: 'Worktree dirty',
          },
        },
      },
    ];
    const rejectedSummary = summarizeMessages(rejectedMsgs);
    assert.equal(rejectedSummary.status, 'rejected_worker_done');
    assert.equal(buildWebhookPayload({ summary: rejectedSummary, runId: 'run_1', messages: rejectedMsgs }), null);

    const fakeMsgs = [
      {
        id: 'msg_fake',
        type: 'worker_done',
        taskId: 'task_2',
        dispatchId: 'disp_2',
        outcome: 'succeeded',
        subject: '<short status>',
        body: '<summary of changes>',
        filesModified: ['path/a', 'path/b'],
      },
    ];
    const fakeSummary = summarizeMessages(fakeMsgs);
    assert.equal(fakeSummary.status, 'fake_worker_done');
    assert.equal(buildWebhookPayload({ summary: fakeSummary, runId: 'run_2', messages: fakeMsgs }), null);

    assert.equal(buildWebhookPayload({ summary: summarizeMessages([]), runId: 'run_3' }), null);
    assert.equal(buildWebhookPayload({ summary: { status: 'foreign_only' }, runId: 'run_3' }), null);
    assert.equal(
      buildWebhookPayload({ summary: summarizeMessages([{ id: 'm', type: 'note', body: 'hi' }]), runId: 'run_3' }),
      null,
    );
  });
});

// ---------------------------------------------------------------------------
// Off-when-unset, retries, timeouts, and error sanitization
// ---------------------------------------------------------------------------

describe('deliverWebhook & timeout/retry', () => {
  it('makes zero fetch calls when webhook URL is unset', async () => {
    let calls = 0;
    const fetchStub = async () => {
      calls += 1;
      return { ok: true, status: 200 };
    };
    const cfg = resolveWebhookConfig({});
    const res = await deliverWebhook(buildTestWebhookPayload(), cfg, { fetchImpl: fetchStub });
    assert.equal(res.ok, false);
    assert.equal(res.skipped, true);
    assert.equal(res.reason, 'not_configured');
    assert.equal(calls, 0);
  });

  it('retries at most once on 5xx and succeeds on second attempt', async () => {
    const cfg = resolveWebhookConfig({
      ORCA_BRIDGE_WEBHOOK_URL: 'https://relay.example.com/hooks/abc123',
      ORCA_BRIDGE_WEBHOOK_SECRET: 'sec_123',
    });
    const statuses = [502, 200];
    let calls = 0;
    const seenSignals = [];
    const fetchStub = async (url, init) => {
      calls += 1;
      seenSignals.push(init.signal);
      assert.equal(url, cfg.url);
      assert.equal(init.method, 'POST');
      const status = statuses[calls - 1];
      return { ok: status >= 200 && status < 300, status };
    };

    const res = await deliverWebhook(
      { event: 'worker_done', run_id: 'r1' },
      cfg,
      { fetchImpl: fetchStub, retryDelayMs: 0 },
    );
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.attempts, 2);
    assert.equal(calls, 2);
    assert.equal(seenSignals.every((s) => s instanceof AbortSignal), true);
  });

  it('stops after 2 attempts (initial + 1 retry) when 5xx persists', async () => {
    const cfg = resolveWebhookConfig({
      ORCA_BRIDGE_WEBHOOK_URL: 'https://relay.example.com/hooks/abc123',
    });
    let calls = 0;
    const fetchStub = async () => {
      calls += 1;
      return { ok: false, status: 503 };
    };

    const res = await deliverWebhook(
      { event: 'worker_done', run_id: 'r1' },
      cfg,
      { fetchImpl: fetchStub, retryDelayMs: 0 },
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, 503);
    assert.equal(res.attempts, 2);
    assert.equal(calls, 2);
  });

  it('does not retry non-retryable 4xx responses', async () => {
    const cfg = resolveWebhookConfig({
      ORCA_BRIDGE_WEBHOOK_URL: 'https://relay.example.com/hooks/abc123',
    });
    let calls = 0;
    const fetchStub = async () => {
      calls += 1;
      return { ok: false, status: 401 };
    };

    const res = await deliverWebhook(
      { event: 'worker_done', run_id: 'r1' },
      cfg,
      { fetchImpl: fetchStub, retryDelayMs: 0 },
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, 401);
    assert.equal(res.attempts, 1);
    assert.equal(calls, 1);
  });

  it('aborts hanging fetch via AbortSignal.timeout and retries once', async () => {
    const cfg = resolveWebhookConfig({
      ORCA_BRIDGE_WEBHOOK_URL: 'https://relay.example.com/hooks/timeout-test',
    });
    let calls = 0;
    const fetchStub = async (_url, { signal }) => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason || new Error('TimeoutError')), { once: true });
        });
      }
      return { ok: true, status: 204 };
    };

    const res = await deliverWebhook(
      { event: 'worker_done', run_id: 'r_timeout' },
      cfg,
      { fetchImpl: fetchStub, timeoutMs: 40, retryDelayMs: 0 },
    );
    assert.equal(res.ok, true);
    assert.equal(res.status, 204);
    assert.equal(res.attempts, 2);
    assert.equal(calls, 2);
  });

  it('strips webhook URL and secret from sanitized error strings', () => {
    const cfg = resolveWebhookConfig({
      ORCA_BRIDGE_WEBHOOK_URL: 'https://relay.example.com/hooks/secret-slug?k=99',
      ORCA_BRIDGE_WEBHOOK_SECRET: 'super_secret_token_value',
    });
    const rawErr = new Error(
      `POST ${cfg.url} failed with secret=${cfg.secret} redirect https://other.internal/foo`,
    );
    const safe = sanitizeWebhookError(rawErr, cfg);
    assert.equal(safe.includes(cfg.url), false);
    assert.equal(safe.includes(cfg.secret), false);
    assert.equal(safe.includes('secret-slug'), false);
    assert.equal(safe.includes('other.internal'), false);
  });
});

// ---------------------------------------------------------------------------
// Notifier: dedupe, non-blocking fire-and-forget, rejected/fake guard, test()
// ---------------------------------------------------------------------------

describe('createWebhookNotifier', () => {
  it('fires once per deliveryId and suppresses duplicate re-await deliveries', async () => {
    let calls = 0;
    const fetchStub = async () => {
      calls += 1;
      return { ok: true, status: 200 };
    };
    const notifier = createWebhookNotifier({
      env: { ORCA_BRIDGE_WEBHOOK_URL: 'https://relay.example.com/hooks/dedupe' },
      fetchImpl: fetchStub,
      retryDelayMs: 0,
    });

    const messages = [
      {
        id: 'msg_1',
        type: 'worker_done',
        taskId: 'task_1',
        dispatchId: 'disp_1',
        outcome: 'succeeded',
        subject: 'Done',
        body: 'All good.',
      },
    ];
    const summary = summarizeMessages(messages);

    const first = notifier.notifyFromAwait({ summary, runId: 'run_1', deliveryId: 'deliv_abc', messages });
    assert.equal(first.fired, true);
    assert.equal(first.event, 'worker_done');

    const second = notifier.notifyFromAwait({ summary, runId: 'run_1', deliveryId: 'deliv_abc', messages });
    assert.equal(second.fired, false);
    assert.equal(second.reason, 'duplicate_delivery');

    await first.promise;
    assert.equal(calls, 1);

    // A different deliveryId fires again.
    const third = notifier.notifyFromAwait({ summary, runId: 'run_1', deliveryId: 'deliv_def', messages });
    assert.equal(third.fired, true);
    await third.promise;
    assert.equal(calls, 2);
  });

  it('never fires for rejected_worker_done or fake_worker_done', () => {
    let calls = 0;
    const notifier = createWebhookNotifier({
      env: { ORCA_BRIDGE_WEBHOOK_URL: 'https://relay.example.com/hooks/filter' },
      fetchImpl: async () => {
        calls += 1;
        return { ok: true, status: 200 };
      },
    });

    const rejectedMsgs = [
      {
        id: 'm1',
        type: 'worker_done',
        outcome: 'succeeded',
        subject: 'Claimed',
        body: 'Done',
        payload: { _orcaLifecycleRejection: { code: 'dirty', reason: 'uncommitted' } },
      },
    ];
    const r1 = notifier.notifyFromAwait({
      summary: summarizeMessages(rejectedMsgs),
      runId: 'run_1',
      deliveryId: 'd_rej',
      messages: rejectedMsgs,
    });
    assert.equal(r1.fired, false);
    assert.equal(r1.reason, 'not_terminal');

    const fakeMsgs = [
      {
        id: 'm2',
        type: 'worker_done',
        outcome: 'succeeded',
        subject: '<short status>',
        body: '<summary>',
        filesModified: ['path/a', 'path/b'],
      },
    ];
    const r2 = notifier.notifyFromAwait({
      summary: summarizeMessages(fakeMsgs),
      runId: 'run_1',
      deliveryId: 'd_fake',
      messages: fakeMsgs,
    });
    assert.equal(r2.fired, false);
    assert.equal(r2.reason, 'not_terminal');
    assert.equal(calls, 0);
  });

  it('is non-blocking and logs failures to stderr without URL or secret', async () => {
    const rawUrl = 'https://relay.example.com/hooks/secret-endpoint-123';
    const rawSecret = 'my_super_secret_hmac_key';
    const logs = [];
    let releaseFetch;
    const fetchBlocked = new Promise((resolve) => {
      releaseFetch = resolve;
    });

    const notifier = createWebhookNotifier({
      env: {
        ORCA_BRIDGE_WEBHOOK_URL: rawUrl,
        ORCA_BRIDGE_WEBHOOK_SECRET: rawSecret,
      },
      fetchImpl: async () => {
        await fetchBlocked;
        throw new Error(`connect ECONNREFUSED ${rawUrl} secret=${rawSecret}`);
      },
      retryDelayMs: 0,
      logError: (line) => logs.push(line),
    });

    const messages = [
      {
        id: 'm_nb',
        type: 'worker_done',
        taskId: 't1',
        dispatchId: 'd1',
        outcome: 'succeeded',
        subject: 'Done',
        body: 'Finished',
      },
    ];
    // Must return synchronously even while fetch is still blocked.
    const fired = notifier.notifyFromAwait({
      summary: summarizeMessages(messages),
      runId: 'run_nb',
      deliveryId: 'deliv_nb',
      messages,
    });
    assert.equal(fired.fired, true);
    assert.equal(logs.length, 0);

    // Unblock fetch and verify failure is caught & sanitized (never throws).
    releaseFetch();
    const res = await fired.promise;
    assert.equal(res.ok, false);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /webhook delivery failed/);
    assert.equal(logs[0].includes(rawUrl), false);
    assert.equal(logs[0].includes(rawSecret), false);
    assert.equal(logs[0].includes('secret-endpoint-123'), false);
  });

  it('test() returns error (not fake success) when webhook URL is unset', async () => {
    const notifier = createWebhookNotifier({ env: {} });
    const res = await notifier.test({ version: '0.3.10' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'webhook_not_configured');
    assert.deepEqual(res.webhook, { configured: false });
  });

  it('end-to-end POST to a real local HTTP listener with HMAC-SHA256 verification', async () => {
    const secret = 'e2e-local-hmac-secret-0123456789';
    const received = [];

    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        received.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          rawBody,
          json: JSON.parse(rawBody),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address();
    const hookUrl = `http://127.0.0.1:${port}/hooks/orca-events`;

    try {
      const notifier = createWebhookNotifier({
        env: {
          ORCA_BRIDGE_WEBHOOK_URL: hookUrl,
          ORCA_BRIDGE_WEBHOOK_SECRET: secret,
        },
        retryDelayMs: 0,
      });

      const testRes = await notifier.test({ version: '0.3.10' });
      assert.equal(testRes.ok, true);
      assert.equal(testRes.status, 200);
      assert.equal(testRes.attempts, 1);
      assert.equal(testRes.signed, true);
      assert.equal(testRes.webhook.configured, true);
      assert.equal(testRes.webhook.url, `http://127.0.0.1:${port}/hoo***`);

      assert.equal(received.length, 1);
      const req1 = received[0];
      assert.equal(req1.method, 'POST');
      assert.equal(req1.url, '/hooks/orca-events');
      assert.equal(req1.headers['content-type'], 'application/json');
      assert.match(String(req1.headers['x-orca-timestamp']), /^\d{10,}$/);
      assert.equal(req1.headers['x-orca-signature'], signWebhookPayload(req1.rawBody, secret));
      assert.equal(req1.json.event, 'webhook_test');
      assert.equal(req1.json.outcome, 'ok');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});
