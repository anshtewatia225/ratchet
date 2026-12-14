# Semantics: what ratchet guarantees

This is the contract. Every other document and every test points back here.

## Vocabulary

- **Run**: one execution of a workflow function with an input. Has an id, a status and an event log.
- **Step**: one `ctx.*` call inside a workflow (`step`, `llm`, `tool`, `sleep`, `waitForApproval`,
  `child`, `now`/`random`/`uuid`). Each gets a **step id** from its position in the code path
  (`1`, `2`, … and `3/0:1` inside branch 0 of a parallel block at step 3).
- **Journal**: the run's append-only event log. The source of truth for everything else.
- **Lease**: a time-limited right for one worker to execute a run. Every claim increments the run's
  **lease epoch**.
- **Execution**: one worker's attempt at making progress on a run, from claim until it finishes,
  suspends, or loses the lease.

## Guarantees

**G1. A completed step never runs again.** Once a step's result is in the journal, every later
execution of the run returns that recorded result instead of re-running the step. This covers LLM
calls (no re-billing), tool calls, child runs, timers, approvals and recorded values.

**G2. Steps are executed at least once.** If a worker dies after a step started but before its
result was journaled, the step runs again on the next execution. For LLM calls this means at most
one re-issued call per lost execution: the call that was in flight.

**G3. At-most-once tools are never re-run automatically.** A tool declared `at-most-once` records
`StepStarted` before it runs. If an execution finds it started but not finished, the runtime does
not guess. It opens an `outcome_unknown` approval and waits for a human (or system) to answer:
*it happened* (with its result), *retry*, or *fail*.

**G4. Idempotent tools get a stable idempotency key.** `runId:stepId`, the same on every retry and
every re-execution, so external systems can deduplicate. Effectively-once = at-least-once delivery
plus a receiver that deduplicates on this key.

**G5. Writes are fenced.** Every write carries the writer's lease epoch and is rejected unless that
epoch is the run's current one *and* the run is leased. A worker that was paused, partitioned or
just slow cannot write after another worker took over, even if it does not know yet.

**G6. Waiting costs no worker.** A run waiting on an approval, a child run or a long timer releases
its lease and holds no process, memory or connection. It can wait for days and resume on any worker.

**G7. No lost wakeups.** If a child finishes, an approval is resolved or a cancel arrives while the
run is executing, the run is re-queued rather than parked, so it never sleeps through the event.

**G8. Replay is exact.** Given the same code and the same journal, re-executing a run produces the
same sequence of step calls and the same result, with no calls to providers, tools or the store.
Any difference in the sequence is detected and reported as `NonDeterminismError` at the first
differing step.

**G9. The runs table never disagrees with the log.** The `runs` row (status, cost, tokens, sequence)
is updated in the same transaction as every append, by the same fold function that tests check
against the log.

## What is NOT guaranteed

**N1. Exactly-once side effects.** Impossible in general: there is always a moment between "the
effect happened" and "the result was recorded". G3 and G4 are the tools for living with that.

**N2. Determinism of code outside `ctx`.** Workflow code must be deterministic between `ctx` calls.
`Date.now()`, `Math.random()`, environment variables, reading files or awaiting a non-ctx promise
will break replay. Use `ctx.now()`, `ctx.random()`, `ctx.uuid()` and put I/O in steps. The runtime
detects divergence (G8); it cannot prevent it.

**N3. In-flight work survives a crash.** A step's partial work (a half-streamed LLM response, a
half-written file) is lost and the step re-runs (G2).

**N4. Changing workflow code under in-flight runs.** A code change that alters the sequence of ctx
calls fails in-flight runs with `NonDeterminismError` when they resume. Bump the workflow version
for incompatible changes and let old runs finish on old code. Replay tests in CI catch this before
deploy.

**N5. Bounded journal size.** Each LLM event stores its full request, so long agent loops grow
quadratically (measured in `docs/results/benchmarks.md`). Content-addressed message storage is the
known fix and is not built.

**N6. Fork isolation from the outside world.** A fork reuses steps that completed before the fork
point. The fork point and everything after it execute live, including tools that touch the outside
world.

## Rules for workflow authors

1. Every side effect goes in `ctx.step` or `ctx.tool`. Nothing else in the function may do I/O.
2. Results must be JSON. Live and replayed results both go through a JSON round-trip, so a `Date`
   comes back as a string either way.
3. Use `ctx.parallel` for concurrency, not `Promise.all` over raw ctx calls. Branches get their own
   step-id scopes, so ids stay deterministic however the branches interleave.
4. Declare tools `at-most-once` unless running them twice is harmless or the receiver deduplicates
   on `ctx.idempotencyKey`.
5. Bump the version when a change would reorder, add or remove ctx calls for runs already in flight.
