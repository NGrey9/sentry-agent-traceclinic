// Entrypoint for TraceClinic // LedgerHawk Sentry Agent Tracing Workbench.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAppServer } from './http_server.mjs';

const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq > 0) {
      const k = t.slice(0, eq).trim();
      const v = t.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (k && !(k in process.env)) process.env[k] = v;
    }
  }
}

const rawPort = process.env.PORT ?? '4398';
if (!/^\d+$/.test(String(rawPort))) {
  console.error(`Invalid PORT: ${rawPort}`);
  process.exit(1);
}
const port = Number(rawPort);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`PORT out of range: ${port}`);
  process.exit(1);
}
const host = process.env.HOST || '127.0.0.1';
const server = createAppServer({ env: process.env });
server.listen(port, host, () => {
  console.log(`TraceClinic // LedgerHawk listening on http://${host}:${port}`);
});
