// Hardened HTTP Server for TraceClinic // LedgerHawk Sentry Agent Tracing Lab.
import { createServer } from 'node:http';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeBeforeAfterDiff } from '../public/engine/ledgerhawk_agent.mjs';
import { redactDsn, runInstrumentedTrace, validateSentryDsn } from './sentry_tracer.mjs';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const DEFAULT_PUBLIC = resolve(HERE, '..', 'public');
const MAX_BODY_BYTES = 64 * 1024;
const MAX_HISTORY = 60;

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
});

const SECURITY_HEADERS = Object.freeze({
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
});

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

export function resolveStaticFile(publicRoot, rawPath) {
  if (typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.includes('\\') || rawPath.startsWith('//')) {
    return null;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes('..') || decoded.startsWith('//')) {
    return null;
  }
  const cleanRel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  if (!cleanRel || cleanRel.startsWith('/')) return null;

  const rootReal = realpathSync(publicRoot);
  const candidate = resolve(rootReal, cleanRel);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + sep)) return null;
  if (!existsSync(candidate)) return null;
  const st = lstatSync(candidate);
  if (st.isSymbolicLink() || !st.isFile()) return null;
  const fileReal = realpathSync(candidate);
  if (!fileReal.startsWith(rootReal + sep)) return null;
  return fileReal;
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (statusCode, message) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.statusCode = statusCode;
      rejectBody(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        fail(413, `Request payload exceeds ${maxBytes} bytes`);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        const parsed = raw ? JSON.parse(raw) : null;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be a plain object');
          err.statusCode = 400;
          rejectBody(err);
          return;
        }
        resolveBody(parsed);
      } catch {
        const err = new Error('Malformed JSON payload');
        err.statusCode = 400;
        rejectBody(err);
      }
    });
    req.on('error', () => fail(400, 'Request stream error'));
  });
}

function guardApiPost(req, res) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  const mime = ct.split(';')[0].trim();
  if (mime !== 'application/json') {
    sendJson(res, 415, { error: 'Content-Type must be application/json' });
    req.resume();
    return false;
  }
  const origin = req.headers.origin;
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const reqHost = String(req.headers.host || '').toLowerCase();
      if (!reqHost || originHost !== reqHost) {
        sendJson(res, 403, { error: 'Cross-origin POST blocked' });
        req.resume();
        return false;
      }
    } catch {
      sendJson(res, 403, { error: 'Malformed Origin header' });
      req.resume();
      return false;
    }
  }
  return true;
}

export function createAppServer({ publicDir = DEFAULT_PUBLIC, env = process.env } = {}) {
  const runHistory = [];

  const server = createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const rawUrl = req.url || '/';
      if (rawUrl.includes('\0') || rawUrl.includes('\\') || rawUrl.startsWith('//')) {
        return sendJson(res, 400, { error: 'Invalid request path' });
      }
      let parsedUrl;
      try {
        parsedUrl = new URL(rawUrl, 'http://localhost');
      } catch {
        return sendJson(res, 400, { error: 'Malformed request URL' });
      }
      const pathname = parsedUrl.pathname;

      if (pathname === '/api/health' && method === 'GET') {
        let dsnValid = false;
        try {
          dsnValid = Boolean(validateSentryDsn(env.SENTRY_DSN));
        } catch {
          dsnValid = false;
        }
        return sendJson(res, 200, {
          ok: true,
          app: 'TraceClinic // LedgerHawk Agent',
          challenge: 'DEV.to Sentry Agent Tracing Challenge (#sentrychallenge)',
          sentryDsnConfigured: dsnValid,
          runsRecorded: runHistory.length,
        });
      }

      if (pathname === '/api/traces/run' && method === 'POST') {
        if (!guardApiPost(req, res)) return;
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const code = err.statusCode || 400;
          if (code === 413) {
            sendJson(res, 413, { error: err.message }, { connection: 'close' });
            req.resume();
            return;
          }
          return sendJson(res, code, { error: err.message });
        }

        const requestedMode = body.mode === 'v2_fixed' ? 'v2_fixed' : body.mode === 'both' ? 'both' : body.mode === 'v1_buggy' ? 'v1_buggy' : null;
        if (!requestedMode) {
          return sendJson(res, 400, { error: 'mode must be v1_buggy, v2_fixed, or both' });
        }
        const convPrefix =
          typeof body.conversationId === 'string' && /^[A-Za-z0-9_-]{3,48}$/.test(body.conversationId)
            ? body.conversationId
            : `conv_dispute_8841`;

        const sendLive = body.sendLive === true;
        const runEnv = sendLive ? env : { ...env, SENTRY_DSN: '' };
        try {
          if (requestedMode === 'both') {
            const before = await runInstrumentedTrace({ mode: 'v1_buggy', conversationId: `${convPrefix}_before`, env: runEnv });
            const after = await runInstrumentedTrace({ mode: 'v2_fixed', conversationId: `${convPrefix}_after`, env: runEnv });
            const diff = computeBeforeAfterDiff(before, after);
            runHistory.push({ ts: new Date().toISOString(), mode: 'both', sent: before.sentryExport.sentToSentry });
            if (runHistory.length > MAX_HISTORY) runHistory.shift();
            return sendJson(res, 200, { ok: true, before, after, diff });
          }
          const run = await runInstrumentedTrace({ mode: requestedMode, conversationId: convPrefix, env: runEnv });
          runHistory.push({ ts: new Date().toISOString(), mode: requestedMode, sent: run.sentryExport.sentToSentry });
          if (runHistory.length > MAX_HISTORY) runHistory.shift();
          return sendJson(res, 200, { ok: true, run });
        } catch (err) {
          return sendJson(res, 400, { error: redactDsn(err?.message || 'Trace run failed', env.SENTRY_DSN) });
        }
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'Unknown API route' });
      }
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { error: 'Method not allowed' });
      }
      const filePath = resolveStaticFile(publicDir, pathname);
      if (!filePath) return sendJson(res, 404, { error: 'Not found' });
      const ext = extname(filePath).toLowerCase();
      const bytes = readFileSync(filePath);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': MIME_TYPES[ext] || 'application/octet-stream',
        'content-length': bytes.length,
        'cache-control': 'no-cache',
      });
      if (method === 'HEAD') res.end();
      else res.end(bytes);
    } catch {
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    }
  });

  return server;
}
