---
title: "Zero Exceptions, $140 Leaked: Catching a 96.7% Token Snowball and 4x Silent HTTP-200 Tool Loop with Sentry Agent Tracing"
published: false
tags: devchallenge, sentrychallenge
---

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02)*

> **3-MINUTE LAUNCH CHECKLIST FOR THANH NHAN NGUYEN (Closes Dec 27, 2026 11:59 PM PT = Dec 28 14:59 VN):**
> 1. Sign up/log in at `https://sentry.io` (Free Developer plan, `$0`, no credit card) → Create a **Node.js** project → Copy your **DSN**.
> 2. Paste `SENTRY_DSN=https://...` into `.env` inside `sentry-agent-traceclinic/` and run `npm run trace:run` (takes 4 seconds — transmits real `v1_buggy` AND `v2_fixed` multi-turn traces!).
> 3. Open your Sentry project → **Dashboards → AI Agents (Overview / Models / Tools)**, **AI Spans Waterfall**, and **Conversations** (`conv_dispute_8841_before_*` vs `conv_dispute_8841_after_*`) → snap 3 real screenshots and drop them into the **Traces and Screenshots** section below!
> 4. Delete this blockquote, set `published: true`, and publish on `dev.to` with tags `devchallenge, sentrychallenge`!

## What I Built

I built **TraceClinic // LedgerHawk**, a multi-turn SaaS billing dispute triage agent (`LedgerHawkBillingAgent`, targeting `gpt-4o-mini` pricing/protocol semantics) paired with an interactive OpenTelemetry AI Spans Workbench and real **`@sentry/node` v11** instrumentation.

LedgerHawk handles 3-turn customer billing disputes (`acct_cloudscale_09`, invoice `INV-2026-0419`):
1. **Turn 1:** Pull the customer's 48-row ERP billing ledger (`fetch_billing_ledger`) and verify the Stripe charge (`lookup_stripe_charge`).
2. **Turn 2:** Verify prior mid-cycle downgrade credit memo `CM-992` (`-$140.00`).
3. **Turn 3:** Compute the exact net refund (`calculate_prorated_refund`) and draft the customer resolution.

Traditional logging showed **0 uncaught exceptions** and `HTTP 200 OK` on every single call. Yet in production simulation, **v1 burned >90% redundant tokens, stalled for seconds on silent retries, and over-refunded `$140.00`**.

## Demo

- **Interactive Browser Trace Workbench (Zero-Key Live Demo):** `https://ngrey9.github.io/nhannt-studio/demos/sentry-agent-traceclinic/` *(live once deployed)*
- **Local Live `@sentry/node` CLI:** `npm run trace:run` (flushes real Before & After multi-turn traces straight into Sentry's AI Agents Dashboard & Conversations view).

## Code

Public MIT Repository: `https://github.com/NGrey9/sentry-agent-traceclinic`

## How I Traced My Agent with Sentry

I instrumented the agent directly with **`@sentry/node` v11.29.0** (`server/sentry_tracer.mjs`), binding multi-turn sessions via `Sentry.setConversationId(convId)` inside `Sentry.withIsolationScope` and wrapping every agent phase in nested OpenTelemetry `gen_ai.*` spans:

```javascript
Sentry.setConversationId(targetConvId);
Sentry.setUser({ id: 'acct_cloudscale_09', username: 'cloudscale_ops' });

await Sentry.startSpan(
  {
    op: 'gen_ai.invoke_agent',
    name: 'invoke_agent LedgerHawkBillingAgent',
    attributes: {
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': 'LedgerHawkBillingAgent',
      'gen_ai.conversation.id': targetConvId,
      'gen_ai.request.model': 'gpt-4o-mini',
    },
  },
  async () => {
    // Nested gen_ai.chat spans with gen_ai.usage.input_tokens / output_tokens
    // Nested gen_ai.execute_tool spans with gen_ai.tool.name / input / output
  }
);
await Sentry.flush(5000);
```

This populates **all three Sentry Agent Tracing surfaces** natively:
- **Dashboards → AI Agents (Overview, Models, Tools):** Token burn, model cost, tool frequency, and P95 latency.
- **Trace Waterfall (AI Spans):** Nested `gen_ai.invoke_agent` → `gen_ai.chat` → `gen_ai.execute_tool` timing bars.
- **Explore → Agents → Conversations:** Multi-turn thread grouped by `gen_ai.conversation.id`.

## What the Traces Showed

### 1. How the Agent Performed (Before vs After)

*(Exact deterministic numbers reproduced by `npm test` and `npm run trace:run`)*:
- **Latency:** Dropped from **`4,714 ms`** → **`1,226 ms`** (**`-74.0%`**, `-3,488 ms`)
- **Input Tokens (3 turns):** Dropped from **`36,955` tokens** → **`1,234` tokens** (**`-96.7%`**, `-35,721` tokens saved)
- **Estimated Cost (`gpt-4o-mini`, per 1,000 disputes):** Dropped from **`$5.66`** → **`$0.26`** (**`-95.4%`**)
- **Tool Calls / Silent Retries:** Dropped from **`6` tool calls (`3` redundant retries)** → **`3` clean tool calls (`0` retries)**
- **Financial Accuracy:** Fixed **`$420.00`** (`+$140.00` silent over-refund) → **`$280.00` exact net refund** (`$0.00` drift)

### 2. What Went Wrong (3 Silent Bugs with 0 Exceptions)

1. **BUG-01 — Context Snowball (`AI Models` & `Conversations`):** `fetch_billing_ledger` returned all 48 raw JSON ERP invoice rows verbatim into conversation history. Every retry and follow-up turn re-sent that entire payload, compounding input tokens quadratically across turns.
2. **BUG-02 — 4× Silent HTTP-200 Tool Retry Storm (`AI Spans Waterfall`):** The Zendesk webhook carried a trailing space (`"INV-2026-0419 "`). `lookup_stripe_charge` returned `HTTP 200 OK` with `{ charges: [], warning: "empty_page" }` (zero exception!), causing the agent loop to silently retry 4 consecutive times (`+2,307ms` wasted retry latency across 3 extra tool + LLM spans).
3. **BUG-03 — Multi-Turn Refund Drift (`Conversations` View):** On Turn 2, the agent correctly acknowledged credit memo `CM-992` (`-$140.00`) in prose, but did not persist `appliedCreditCents` in conversation-scoped tool state. On Turn 3, `calculate_prorated_refund` was called with `priorCreditCents: 0`, silently over-issuing `$420.00` instead of `$280.00`.

### 3. How I Fixed It

1. **Compact Server-Side Ledger Projection:** `toolFetchBillingLedger` filters server-side to the disputed invoice + active credit memos before returning to prompt memory (`>10×` payload reduction).
2. **Canonical Input Normalization + Explicit Tool Status:** `normalizeInvoiceId(raw)` trims and uppercases IDs before calling `lookup_stripe_charge`, resolving the Stripe charge on attempt #1 (`78ms`, `0` retries).
3. **Conversation-Scoped Financial Invariant:** Bound `appliedCreditCents` to conversation state keyed by `gen_ai.conversation.id` and enforced `refundCents === grossCents - appliedCreditCents` inside `toolCalculateProratedRefund`.

## Traces and Screenshots

> **[INSERT 3 REAL SCREENSHOTS FROM YOUR SENTRY PROJECT AFTER RUNNING `npm run trace:run`]:**
> 1. `Sentry → Dashboards → AI Agents` showing before/after token drop & tool call frequency.
> 2. `Sentry → Trace Detail (AI Spans)` showing the 4× stacked `execute_tool lookup_stripe_charge` retry storm (`v1_buggy`) vs clean single span (`v2_fixed`).
> 3. `Sentry → Explore → Agents → Conversations` showing `conv_dispute_8841_before` vs `conv_dispute_8841_after` multi-turn threading.

## Bonus

All three Bonus goals are built directly into the trace walkthrough:
- **Conversations (`Sentry.setConversationId`):** Threading all 3 billing turns under `gen_ai.conversation.id` caught **BUG-03** (the `$140.00` credit memo dropped between Turn 2 prose and Turn 3 tool invocation) — a bug invisible in isolated single-turn spans.
- **Broken Tool Calls:** `gen_ai.execute_tool` payload inspection (`gen_ai.tool.input` `"INV-2026-0419 "` vs `gen_ai.tool.output` `{ charges: [] }`) exposed a silent HTTP-200 failure loop that never tripped Sentry Errors.
- **Wasted Tokens:** Inspecting `gen_ai.usage.input_tokens` per turn exposed how one unprojected 48-row tool response compounded across retries into `>90%` avoidable token spend.
