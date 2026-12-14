# ratchet

**Durable execution for LLM agents, on Postgres.** Kill a worker mid-run with `kill -9`, and
another worker picks the run up and finishes it without repeating any completed LLM call or
tool call.

<!-- demo GIF: pnpm demo → tree fans out → kill a worker → takeover → approve → done → fork -->

Write an agent as a plain async TypeScript function. ratchet journals every LLM call, tool call,
timer, approval and child run to Postgres. If the process dies, the function re-runs from the top
on another worker, and every step that already finished returns its recorded result instantly.
Runs can wait days for a human without holding a process. Any run can be replayed against new code
or forked from any step with a different model or prompt.

- **Tested under real faults**: 500 generated workflows (1,251 runs), 6 worker processes, 125 hard
  kills, 83 crashes at write boundaries, 26 frozen "zombie" workers. 12 invariants, 0 violations,
  every result identical to a fault-free run. [Report](docs/results/chaos.md)
- **Explicit side-effect semantics**: tools are idempotent (with a stable idempotency key) or
  at-most-once (never retried blindly; an unknown outcome becomes a human decision).
- **Fenced writes**: a worker that froze past its lease cannot write after another worker took over.
- **One dependency**: Postgres. No Docker needed locally either; `pnpm demo` starts an embedded one.

## Quickstart

```bash
pnpm install
pnpm demo          # Postgres + API + 3 workers + dashboard on http://127.0.0.1:4000
```

The demo starts a research agent: a planner fans out to 3 tool-using sub-agents (child runs), drafts
a report, waits for your approval, then publishes. It runs on a deterministic mock LLM, so it is
free and needs no API key.

**The 30-second demo:** watch the run tree fan out → press **Kill** on a busy worker in the
Workers panel → its runs show a lease takeover in the timeline and finish on other workers →
approve the draft in the Approvals inbox → open any LLM step and **Fork from here** with a
different system prompt.

Other commands: `pnpm test` · `pnpm chaos` · `pnpm bench` · `pnpm dev` (hot reload) · `pnpm typecheck` · `pnpm lint`

## Example

```ts
import { z } from 'zod';
import { defineTool, defineWorkflow } from '@ratchet/core';

const publish = defineTool({
  name: 'publish', description: 'Publish the report', schema: z.object({ body: z.string() }),
  semantics: 'at-most-once',                       // never re-run blindly after a crash
  run: async ({ body }, { idempotencyKey }) => api.post('/reports', { body, idempotencyKey }),
});

export const research = defineWorkflow('research', 1, async (ctx, input: { question: string }) => {
  const plan = await ctx.llm('plan', { model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: input.question }] });
  const topics = JSON.parse(plan.text).topics as string[];
  const notes = await ctx.parallel(topics.map((t) => (c) => c.child(`sub ${t}`, 'subagent', { topic: t })));
  const draft = await ctx.llm('draft', { model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: notes.join('\n') }] });
  const ok = await ctx.waitForApproval('publish?', { draft: draft.text });   // can wait for days; holds no worker
  if (ok.approved) await ctx.tool(publish, { body: draft.text });
});
```

The full version is in [examples/research](examples/research/src/index.ts). (Phase 1 ships the mock
provider; real provider adapters come in Phase 2.)

## How it works

1. **Journal.** Every `ctx.*` call gets a deterministic step id from its position in the code
   (`3`, or `2/1:4` inside branch 1 of a parallel block). Its result is appended to an event log.
2. **Replay on resume.** A resumed run re-executes the function from the top. Calls with a recorded
   result return it without executing; the first call without one runs live.
3. **Leases and fencing.** A worker claims a run with `FOR UPDATE SKIP LOCKED`, bumps its
   `lease_epoch`, and heartbeats. Every append checks the epoch inside the same transaction, so a
   stale worker's write is rejected.
4. **Suspension.** A call that must wait (approval, child, long timer) never resolves. When nothing
   else is in flight, the run is parked and the worker freed. A signal, a child finishing, or a timer
   requeues it.
5. **Semantics.** Steps are at-least-once; at-most-once tools record "started" first and turn an
   uncertain outcome into an approval. Full contract: [docs/semantics.md](docs/semantics.md).

Design, with the failure-mode table and zombie sequence: [docs/design.md](docs/design.md).
Decisions: [docs/adr](docs/adr).

## Results

### Chaos ([full report](docs/results/chaos.md))

| | |
|---|---|
| Workflows / total runs | 500 / 1,251 (random depth, fan-out, tools, approvals, sleeps, failures) |
| Faults | 125 hard kills · 83 self-crashes at write boundaries · 26 zombie freezes (44 stale executions fenced) · 9% LLM error rate |
| Invariants | **12/12 pass**: terminal state, contiguous log, no step completed twice, no stale-epoch write, projection = fold of log, at-most-once ≤ 1, idempotent effects deduplicated, results = fault-free oracle |
| LLM calls | 2,046 total; 140 re-issued (calls in flight when their worker died or froze); 0 completed calls repeated |

### Benchmarks ([full report](docs/results/benchmarks.md))

One laptop (i5-1335U, Windows, embedded Postgres 19), single trials. Shape matters more than the
absolute numbers.

| | |
|---|---|
| Journaling cost per step | p50 8.2 ms, p99 13.9 ms (two fenced commits); about 3% of a 300 ms LLM call |
| Wasted LLM work per crash (10-call agent, 200 trials) | durable resume **0.5** calls (4.2% of tokens) vs restart-from-scratch **4.6** calls (31.2%) |
| Recovery after a hard kill | tracks the lease: 1 s lease → 0.96 s, 10 s lease → 9.7 s |
| Throughput (zero-latency mock) | peaks at ~450 steps/s with 2 worker processes; beyond that, workers and Postgres compete for one laptop CPU (disabling the commit flush barely helped; not profiled yet) |
| Storage | ~317 bytes per event including indexes; LLM events grow per turn (the known quadratic) |

## Comparison

ratchet is a portfolio-scale runtime built to understand and test the core ideas. For production,
use one of these:

| | Model | Where it shines vs ratchet |
|---|---|---|
| **Temporal** | Code-first journaling, separate server cluster | Battle-tested at huge scale; deterministic sandbox for workflow code; many SDKs; versioning tooling |
| **Restate** | Journaling, own log-structured server | Low latency, virtual objects, built-in RPC between services |
| **DBOS** | Journaling as a library on Postgres | Closest in architecture; production-ready, more languages, queues and scheduling |
| **Inngest** | Step functions over HTTP, hosted or self-hosted | Event-driven triggers, serverless-friendly, flow control |
| **LangGraph** | Graph of nodes with checkpointing | Agent-specific abstractions and ecosystem; checkpoint per node rather than per call |

What ratchet does that's specific to agents: per-tool side-effect semantics with `outcome_unknown`
approvals, LLM cost and token accounting in the journal, fork-from-step with model and prompt
overrides, and provenance/taint fields on every event (the hook for the Phase 3 tool firewall).

## Limitations

- **Quadratic LLM journal growth**: each LLM event stores its full request; long agent loops grow
  O(turns²). Fix: content-addressed message storage (not built).
- **One commit per write**: throughput tops out around 450 steps/s on a laptop (see benchmarks).
  Batching appends is the known fix.
- **Recovery ≈ lease TTL**: dead workers are detected only by lease expiry.
- **Determinism is detected, not enforced**: `Date.now()` in workflow code is caught only if it
  changes the step sequence (a lint rule covers the examples).
- **Single Postgres primary**, no retention policy, no multi-tenant isolation, mock LLM only in Phase 1.

## Repository

```
packages/core        events, store interface, executor, ctx API, replay, fork, in-memory store
packages/store-pg    Postgres store: migrations, fenced append, SKIP LOCKED claim, signals, NOTIFY
packages/llm         provider interface, deterministic mock with seeded faults, price table
packages/worker      worker process: claim loop, heartbeats, fault injection
packages/server      Fastify REST + SSE
packages/dashboard   React + TanStack Query + React Flow
packages/chaos       seeded workload generator, multi-process fault harness, SQL invariants
packages/bench       benchmarks
examples/research    the demo agent
docs/                semantics, design, ADRs, results
```

Roadmap: Phase 2 builds a coding agent on this runtime, scored on SWE-bench Verified. Phase 3 adds
a policy and taint-tracking firewall at the tool boundary.
