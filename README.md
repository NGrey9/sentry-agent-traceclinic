# TraceClinic // LedgerHawk — Sentry AI Agent Tracing Lab

Submission for the **DEV.to Sentry Agent Tracing Challenge (`#sentrychallenge`, `$3,000` cash pool)** — MIT License.

> **0 Uncaught Exceptions. 3 Silent Production Failures.** Traditional error monitoring sees `HTTP 200 OK` across all three turns of our SaaS billing dispute agent (`LedgerHawk`). Only **Sentry AI Agent Monitoring** (`@sentry/node` v11 `gen_ai.invoke_agent`, `gen_ai.chat`, `gen_ai.execute_tool`, and `Sentry.setConversationId`) exposes the exact spans burning tokens, looping silently on whitespace, and over-refunding `$140.00`.

## The 3 Silent Bugs Caught by Sentry Agent Tracing

| Bug | Sentry View That Caught It | Before (`v1_buggy`) | After (`v2_fixed`) |
| --- | --- | --- | --- |
| **BUG-01: Context Snowball** | AI Models & Conversations | 48-row raw ERP dump re-sent on every retry & turn (**`36,955` input tokens**) | Compact server-side projection (**`1,234` tokens, `-96.7%`**) |
| **BUG-02: Silent HTTP-200 Tool Retry Storm** | AI Spans Waterfall (`gen_ai.execute_tool`) | Trailing space in `"INV-2026-0419 "` returned `200 { charges: [] }` → **3 redundant retries** (`4,714 ms` total) | `normalizeInvoiceId()` + explicit span status → **0 retries** (`1,226 ms`, `-74.0%`) |
| **BUG-03: Multi-Turn Refund Drift** | Conversations (`gen_ai.conversation.id`) | Turn 3 dropped Turn 2's `$140` credit memo `CM-992` → issued **`$420.00`** (`+$140` leak) | Conversation-scoped `appliedCreditCents` + invariant check → **`$280.00` exact** |

## Quick Start (Send Real Traces to Sentry in 60 Seconds!)

```bash
npm install
npm test

# 1. Copy .env.example -> .env and paste your FREE Sentry DSN (https://sentry.io)
# 2. Transmit real Before (v1_buggy) & After (v2_fixed) AI Agent traces to Sentry:
npm run trace:run

# 3. Launch the interactive TraceClinic AI Spans Workbench:
npm start
# Open http://127.0.0.1:4398
```

## Real `@sentry/node` v11 Instrumentation (`server/sentry_tracer.mjs`)
- Calls `Sentry.init({ dsn, tracesSampleRate: 1.0, sendDefaultPii: true })` with strict HTTPS `*.sentry.io` DSN validation.
- Binds every multi-turn run via `Sentry.setConversationId(convId)` inside `Sentry.withIsolationScope(...)` and attaches `gen_ai.conversation.id`, `gen_ai.agent.name`, `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.tool.name`, `gen_ai.tool.input`, and `gen_ai.tool.output` across nested `gen_ai.invoke_agent` → `gen_ai.chat` → `gen_ai.execute_tool` spans.
- Zero external CDNs; static GitHub Pages browser mode runs cleanly with zero 404 console errors.
