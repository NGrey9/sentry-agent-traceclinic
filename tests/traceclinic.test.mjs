import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  computeBeforeAfterDiff,
  DISPUTE_SCENARIO,
  normalizeInvoiceId,
  runLedgerHawkConversation,
  toolCalculateProratedRefund,
  toolFetchBillingLedger,
  toolLookupStripeCharge,
} from '../public/engine/ledgerhawk_agent.mjs';
import { redactDsn, runInstrumentedTrace, validateSentryDsn } from '../server/sentry_tracer.mjs';
import { createAppServer, resolveStaticFile } from '../server/http_server.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('1. LedgerHawk v1_buggy reproduces all 3 silent bugs with 0 uncaught exceptions', async () => {
  const before = await runLedgerHawkConversation({ mode: 'v1_buggy' });
  assert.equal(before.summary.uncaughtExceptions, 0);
  assert.equal(before.summary.silentToolRetries, 3);
  assert.equal(before.summary.refundUsd, 420);
  assert.equal(before.summary.financialDriftUsd, 140);
  assert.ok(before.summary.totalInputTokens > 15000, `Expected token snowball > 15k, got ${before.summary.totalInputTokens}`);
  assert.equal(before.bugsDetected.length, 3);

  // Verify exact OpenTelemetry gen_ai.* span hierarchy & conversation ID binding
  assert.equal(before.spans[0].op, 'gen_ai.invoke_agent');
  assert.ok(before.spans.some((s) => s.op === 'gen_ai.chat'));
  assert.ok(before.spans.some((s) => s.op === 'gen_ai.execute_tool'));
  for (const sp of before.spans) {
    assert.equal(sp.attributes['gen_ai.conversation.id'], before.conversationId);
  }
});

test('2. LedgerHawk v2_fixed eliminates >85% token burn, all 3 silent retries, and $140 refund drift', async () => {
  const before = await runLedgerHawkConversation({ mode: 'v1_buggy' });
  const after = await runLedgerHawkConversation({ mode: 'v2_fixed' });
  const diff = computeBeforeAfterDiff(before, after);

  assert.equal(after.summary.silentToolRetries, 0);
  assert.equal(after.summary.refundUsd, 280);
  assert.equal(after.summary.financialDriftUsd, 0);
  assert.ok(diff.inputTokenReductionPct >= 85, `Expected >=85% token drop, got ${diff.inputTokenReductionPct}%`);
  assert.ok(diff.latencyReductionPct >= 60, `Expected >=60% latency drop, got ${diff.latencyReductionPct}%`);
  assert.equal(diff.retriesEliminated, 3);
  assert.equal(diff.driftEliminatedUsd, 140);
});

test('3. Individual tool functions demonstrate exact root causes and deterministic fixes', () => {
  assert.equal(normalizeInvoiceId('  inv-2026-0419 \t'), 'INV-2026-0419');

  const rawDump = toolFetchBillingLedger({ accountId: DISPUTE_SCENARIO.accountId, invoiceId: 'INV-2026-0419 ', mode: 'v1_buggy' });
  const compact = toolFetchBillingLedger({ accountId: DISPUTE_SCENARIO.accountId, invoiceId: 'INV-2026-0419 ', mode: 'v2_fixed' });
  assert.equal(rawDump.rowCount, 48);
  assert.equal(compact.projected, true);
  assert.ok(JSON.stringify(compact).length * 10 < JSON.stringify(rawDump).length);

  const emptyHit = toolLookupStripeCharge({ invoiceId: 'INV-2026-0419 ', mode: 'v1_buggy' });
  const exactHit = toolLookupStripeCharge({ invoiceId: 'INV-2026-0419 ', mode: 'v2_fixed' });
  assert.equal(emptyHit.httpStatus, 200);
  assert.equal(emptyHit.charges.length, 0);
  assert.equal(exactHit.charges.length, 1);

  assert.equal(toolCalculateProratedRefund({ grossCents: 42000, priorCreditCents: 14000, mode: 'v1_buggy' }).refundCents, 42000);
  assert.equal(toolCalculateProratedRefund({ grossCents: 42000, priorCreditCents: 14000, mode: 'v2_fixed' }).refundCents, 28000);
});

test('4. SENTRY_DSN validator blocks SSRF, plaintext HTTP, non-sentry hosts, and redacts credentials', () => {
  const valid = 'https://abcdef0123456789abcdef0123456789@o4501234567.ingest.us.sentry.io/4509876543';
  assert.equal(validateSentryDsn(valid), valid);
  assert.equal(validateSentryDsn(''), null);
  assert.throws(() => validateSentryDsn('http://abcdef0123456789abcdef0123456789@o1.ingest.sentry.io/123'));
  assert.throws(() => validateSentryDsn('https://abcdef0123456789abcdef0123456789@evil.example/123'));
  assert.throws(() => validateSentryDsn('https://abcdef0123456789abcdef0123456789:secret@o1.ingest.sentry.io/123'));
  assert.throws(() => validateSentryDsn('https://nothexkey@o1.ingest.sentry.io/123'));
  assert.throws(() => validateSentryDsn('https://abcdef0123456789abcdef0123456789@o1.ingest.sentry.io/notanumber'));

  const leaked = redactDsn(`failed contacting ${valid} with key abcdef0123456789abcdef0123456789`, valid);
  assert.ok(!leaked.includes('abcdef0123456789abcdef0123456789'));
  assert.ok(leaked.includes('[REDACTED_DSN]'));
});

test('5. runInstrumentedTrace runs cleanly in zero-key preview mode without requiring SENTRY_DSN', async () => {
  const out = await runInstrumentedTrace({ mode: 'v2_fixed', env: {} });
  assert.equal(out.sentryExport.sentToSentry, false);
  assert.equal(out.sentryExport.mode, 'LOCAL_INSTRUMENTED_PREVIEW');
  assert.equal(out.summary.refundUsd, 280);
});

test('6. Static path resolver and HTTP server enforce traversal, // -> 400, CSRF 415/403, 400 JSON, and 413 body cap', async () => {
  const pub = join(REPO_ROOT, 'public');
  assert.ok(resolveStaticFile(pub, '/'));
  assert.equal(resolveStaticFile(pub, '/../package.json'), null);
  assert.equal(resolveStaticFile(pub, '/..%2fpackage.json'), null);
  assert.equal(resolveStaticFile(pub, '//evil.example/a'), null);
  assert.equal(resolveStaticFile(pub, '/index.html%00.png'), null);

  const server = createAppServer({ env: {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const h = await fetch(`${base}/api/health`);
    assert.equal(h.status, 200);
    assert.equal(h.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(h.headers.get('x-frame-options'), 'DENY');
    assert.ok(h.headers.get('content-security-policy').includes("default-src 'self'"));

    const protoRel = await new Promise((resStatus, rejStatus) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: '//package.json', method: 'GET' }, (res) => {
        res.resume();
        res.on('end', () => resStatus(res.statusCode));
      });
      req.on('error', rejStatus);
      req.end();
    });
    assert.equal(protoRel, 400);

    // CSRF defenses
    const badCt = await fetch(`${base}/api/traces/run`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ mode: 'both' }),
    });
    assert.equal(badCt.status, 415);

    const badOrigin = await fetch(`${base}/api/traces/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ mode: 'both' }),
    });
    assert.equal(badOrigin.status, 403);

    // Malformed JSON / invalid mode -> 400
    for (const bad of ['null', '[]', '{bad', '{"mode":"unknown"}']) {
      const r = await fetch(`${base}/api/traces/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: bad,
      });
      assert.equal(r.status, 400);
    }

    // Oversized >64 KiB body -> 413
    const bigStatus = await new Promise((resStatus, rejStatus) => {
      const req = http.request(
        { hostname: '127.0.0.1', port, path: '/api/traces/run', method: 'POST', headers: { 'content-type': 'application/json' } },
        (res) => {
          res.resume();
          res.on('end', () => resStatus(res.statusCode));
        }
      );
      req.on('error', rejStatus);
      req.end(JSON.stringify({ mode: 'both', pad: 'X'.repeat(80 * 1024) }));
    });
    assert.equal(bigStatus, 413);

    // Valid A/B run returns full before/after/diff
    const ok = await fetch(`${base}/api/traces/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'both', sendLive: false }),
    });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.ok, true);
    assert.equal(data.after.summary.refundUsd, 280);
    assert.ok(data.diff.inputTokenReductionPct >= 85);
  } finally {
    const closed = new Promise((r) => server.close(r));
    server.closeAllConnections?.();
    await closed;
  }
});

test('7. v2 regressions: strict unsigned OTel hex traceId/spanId, strict MIME 415, boolean sendLive, and strict DSN/redaction', async () => {
  // 1. All traceId (32 hex) and spanId/parentSpanId (16 hex) are valid unsigned OTel hex across both modes
  for (const mode of ['v1_buggy', 'v2_fixed']) {
    const run = await runLedgerHawkConversation({ mode });
    assert.match(run.traceId, /^[0-9a-f]{32}$/, `Invalid traceId in ${mode}: ${run.traceId}`);
    for (const sp of run.spans) {
      assert.match(sp.traceId, /^[0-9a-f]{32}$/);
      assert.match(sp.spanId, /^[0-9a-f]{16}$/, `Invalid spanId in ${mode}: ${sp.spanId}`);
      if (sp.parentSpanId !== null) {
        assert.match(sp.parentSpanId, /^[0-9a-f]{16}$/, `Invalid parentSpanId in ${mode}: ${sp.parentSpanId}`);
      }
    }
  }

  // 2. Strict DSN rejects /0, non-443 port, query, hash, and redacts case-insensitively
  assert.throws(() => validateSentryDsn('https://abcdef0123456789abcdef0123456789@o1.ingest.sentry.io/0'));
  assert.throws(() => validateSentryDsn('https://abcdef0123456789abcdef0123456789@o1.ingest.sentry.io:8443/123'));
  assert.throws(() => validateSentryDsn('https://abcdef0123456789abcdef0123456789@o1.ingest.sentry.io/123?foo=bar'));
  assert.throws(() => validateSentryDsn('https://abcdef0123456789abcdef0123456789@o1.ingest.sentry.io/123#frag'));
  const upperDsn = 'https://ABCDEF0123456789ABCDEF0123456789@o1.ingest.sentry.io/123';
  const redacted = redactDsn('error key abcdef0123456789abcdef0123456789 failed', upperDsn);
  assert.ok(!redacted.toLowerCase().includes('abcdef0123456789abcdef0123456789'));

  // 3. Exact MIME check blocks application/json-evil (415) and string sendLive:"false" stays in preview (200 even with invalid DSN)
  const server = createAppServer({ env: { SENTRY_DSN: 'not-a-valid-dsn' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const evilMime = await fetch(`${base}/api/traces/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json-evil' },
      body: JSON.stringify({ mode: 'both' }),
    });
    assert.equal(evilMime.status, 415);

    const strFalse = await fetch(`${base}/api/traces/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ mode: 'v2_fixed', sendLive: 'false' }),
    });
    assert.equal(strFalse.status, 200);
    const body = await strFalse.json();
    assert.equal(body.run.sentryExport.sentToSentry, false);
  } finally {
    const closed = new Promise((r) => server.close(r));
    server.closeAllConnections?.();
    await closed;
  }
});
