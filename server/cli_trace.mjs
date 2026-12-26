// One-command CLI (`npm run trace:run`) to send BOTH v1_buggy (Before) & v2_fixed (After)
// multi-turn AI agent traces directly into Sentry AI Agent Monitoring & Conversations.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { computeBeforeAfterDiff } from '../public/engine/ledgerhawk_agent.mjs';
import { runInstrumentedTrace } from './sentry_tracer.mjs';

// Load local .env if present (without external dotenv dependency)
const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (k && !(k in process.env)) process.env[k] = v;
    }
  }
}

const runTag = String(Date.now()).slice(-5);
const before = await runInstrumentedTrace({
  mode: 'v1_buggy',
  conversationId: `conv_dispute_8841_before_${runTag}`,
  env: process.env,
  realDelay: Boolean(process.env.SENTRY_DSN),
});
const after = await runInstrumentedTrace({
  mode: 'v2_fixed',
  conversationId: `conv_dispute_8841_after_${runTag}`,
  env: process.env,
  realDelay: Boolean(process.env.SENTRY_DSN),
});
const diff = computeBeforeAfterDiff(before, after);

console.log('\n=== TraceClinic // LedgerHawk Sentry Agent Tracing Run ===');
console.log(`Sentry Export Mode: ${before.sentryExport.mode} (Sent: ${before.sentryExport.sentToSentry})`);
console.log(`BEFORE (v1_buggy): ${before.summary.totalDurationMs}ms | ${before.summary.totalInputTokens} in-tok | ${before.summary.silentToolRetries} retries | Refund $${before.summary.refundUsd.toFixed(2)} (Drift +$${before.summary.financialDriftUsd.toFixed(2)}) | Conv: ${before.conversationId}`);
console.log(`AFTER  (v2_fixed): ${after.summary.totalDurationMs}ms | ${after.summary.totalInputTokens} in-tok | ${after.summary.silentToolRetries} retries | Refund $${after.summary.refundUsd.toFixed(2)} (Drift $${after.summary.financialDriftUsd.toFixed(2)}) | Conv: ${after.conversationId}`);
console.log(`VERIFIED DELTA:    -${diff.latencyReductionPct}% latency | -${diff.inputTokenReductionPct}% input tokens | -${diff.costReductionPct}% cost | ${diff.retriesEliminated} retries eliminated | $${diff.driftEliminatedUsd.toFixed(2)} over-refund prevented\n`);
