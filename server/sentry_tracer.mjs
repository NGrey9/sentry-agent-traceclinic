// Real @sentry/node v11 AI Agent Monitoring & Conversation Tracing Bridge for TraceClinic.
// Validates SENTRY_DSN strictly against *.sentry.io HTTPS allowlist and wraps gen_ai.* spans natively.
import * as Sentry from '@sentry/node';
import { runLedgerHawkConversation } from '../public/engine/ledgerhawk_agent.mjs';

let initializedDsn = null;

/** Strictly validate a Sentry DSN (HTTPS only, sentry.io or *.sentry.io host, numeric project ID). */
export function validateSentryDsn(rawDsn) {
  const s = String(rawDsn || '').trim();
  if (!s) return null;
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error('Malformed SENTRY_DSN URL');
  }
  if (parsed.protocol !== 'https:') throw new Error('SENTRY_DSN must use https:');
  if (!parsed.username || !/^[a-fA-F0-9]{16,64}$/.test(parsed.username)) {
    throw new Error('SENTRY_DSN public key must be a valid hex key');
  }
  if (parsed.password) throw new Error('SENTRY_DSN must not contain a secret password');
  const host = parsed.hostname.toLowerCase();
  if (host !== 'sentry.io' && !host.endsWith('.sentry.io')) {
    throw new Error('SENTRY_DSN host must be sentry.io or *.sentry.io');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('SENTRY_DSN must use standard HTTPS port 443');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('SENTRY_DSN must not contain query parameters or hash fragments');
  }
  if (!/^\/[1-9]\d*$/.test(parsed.pathname)) {
    throw new Error('SENTRY_DSN path must be a positive numeric project ID (e.g. /4501234567890)');
  }
  return parsed.toString();
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactDsn(msg, dsn) {
  let out = String(msg || '');
  const clean = String(dsn || '').trim();
  if (clean.length >= 8) {
    out = out.replace(new RegExp(escapeRegExp(clean), 'gi'), '[REDACTED_DSN]');
    try {
      const u = new URL(clean);
      if (u.username) {
        out = out.replace(new RegExp(escapeRegExp(u.username), 'gi'), '[REDACTED_KEY]');
      }
    } catch {}
  }
  return out;
}

/** Run LedgerHawk with real @sentry/node startSpan + setConversationId and flush to Sentry when SENTRY_DSN is set. */
export async function runInstrumentedTrace({
  mode = 'v1_buggy',
  conversationId = null,
  env = process.env,
  realDelay = false,
} = {}) {
  const rawDsn = String(env.SENTRY_DSN || '').trim();
  let safeDsn = null;
  if (rawDsn) {
    safeDsn = validateSentryDsn(rawDsn);
  }

  if (!safeDsn) {
    const run = await runLedgerHawkConversation({ mode, conversationId, realDelay: false });
    return {
      ...run,
      sentryExport: {
        sentToSentry: false,
        mode: 'LOCAL_INSTRUMENTED_PREVIEW',
        note: 'Set SENTRY_DSN in .env (free Sentry Developer tier) and run `npm run trace:run` or click Send Live Trace.',
      },
    };
  }

  if (initializedDsn !== safeDsn) {
    if (initializedDsn) {
      await Sentry.close(2000).catch(() => {});
    }
    Sentry.init({
      dsn: safeDsn,
      tracesSampleRate: 1.0,
      sendDefaultPii: true,
      environment: String(env.SENTRY_ENVIRONMENT || 'dev-challenge').slice(0, 40),
      release: String(env.SENTRY_RELEASE || 'ledgerhawk-agent@1.0.0').slice(0, 64),
    });
    initializedDsn = safeDsn;
  }

  const targetConvId = conversationId || `conv_dispute_8841_${mode === 'v2_fixed' ? 'fixed' : 'buggy'}`;

  let liveSentryTraceId = null;
  const run = await Sentry.withIsolationScope(async () => {
    if (typeof Sentry.setConversationId === 'function') {
      Sentry.setConversationId(targetConvId);
    }
    Sentry.setUser({ id: 'acct_cloudscale_09', username: 'cloudscale_ops' });
    Sentry.setTag('traceclinic.mode', mode);

    return runLedgerHawkConversation({
      mode,
      conversationId: targetConvId,
      realDelay,
      spanHook: async ({ op, name, status, attributes }, work) => {
        return Sentry.startSpan({ op, name, attributes }, async (span) => {
          if (!liveSentryTraceId && span && typeof span.spanContext === 'function') {
            liveSentryTraceId = span.spanContext().traceId || null;
          }
          const out = await work();
          if (span && typeof span.setAttributes === 'function') {
            span.setAttributes(attributes);
          }
          if (span && status === 'error' && typeof span.setStatus === 'function') {
            span.setStatus({ code: 2, message: 'tool_error' });
          }
          return out;
        });
      },
    });
  });

  const flushed = await Sentry.flush(5000);
  return {
    ...run,
    sentryExport: {
      sentToSentry: true,
      flushed: Boolean(flushed),
      liveSentryTraceId: liveSentryTraceId || run.traceId,
      conversationId: targetConvId,
      mode: 'LIVE_SENTRY_SDK_V11',
      note: 'Transmitted live gen_ai.invoke_agent, gen_ai.chat, gen_ai.execute_tool & gen_ai.conversation.id spans via @sentry/node.',
    },
  };
}
