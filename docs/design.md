# ratchet: design

This document explains how ratchet works and why. The guarantees themselves are in
[semantics.md](semantics.md); the individual decisions are in [adr/](adr/).

## 1. Goals and non-goals

**Goals**
- An LLM agent written as a plain async TypeScript function survives process crashes, deploys and
  multi-day waits, and resumes without repeating completed LLM calls or tool calls.
- Side-effect semantics are explicit per tool, and uncertainty is shown to a human rather than hidden.
- One dependency: Postgres. Runs on a laptop without Docker or admin rights.
- Everything about a run can be inspected, replayed against new code and forked from any step.
- The guarantees are tested under real faults (process kills, freezes, provider errors), not assumed.

**Non-goals**
- High-throughput stream processing. The ceiling is one Postgres primary (see benchmarks).
- Exactly-once side effects against arbitrary systems (impossible; see semantics N1).
- Multi-language SDKs, a hosted service, or multi-region.
- Running untrusted workflow code. Workflow code is trusted; *data* the agent reads is not
  (Phase 3 handles that at the tool boundary).

## 2. Architecture

```mermaid
flowchart LR
  subgraph Workers["worker processes (N)"]
    W1[claim loop + heartbeat] --> E1[RunExecution]
    E1 --> CTX[ctx API: step / llm / tool / sleep / approval / child / parallel]
  end
  CTX -- fenced appends --> PG[(Postgres<br/>runs · events · signals · workers)]
  W1 -- claim: FOR UPDATE SKIP LOCKED --> PG
  PG -- LISTEN/NOTIFY hints --> W1
  API[Fastify API] --> PG
  PG -- NOTIFY --> API
  API -- SSE --> UI[React dashboard]
  UI -- start / cancel / approve / fork / kill worker --> API
```

| Package | Role |
|---|---|
| `core` | Event schema, `Store` interface, executor, ctx API, journal, projection, replay, fork, in-memory store |
| `store-pg` | Postgres store: migrations, fenced append, claim, signals, NOTIFY |
| `llm` | Provider interface, deterministic mock with seeded faults, price table |
| `worker` | Worker process: claim loop, heartbeats, fault injection, process spawner |
| `server` | REST + SSE API |
| `dashboard` | Runs, run tree, step timeline, approvals inbox, workers panel, fork dialog |
| `chaos` | Seeded workload generator, multi-process fault harness, invariant checker |
| `bench` | Benchmarks |

## 3. Data model

```
runs     id PK, workflow, workflow_version, input, status, parent_run_id, root_run_id,
         lease_owner, lease_epoch, lease_expires_at, wake_at, wake_requested, cancel_requested,
         next_seq, result, error, cost_usd, input/output_tokens, llm_calls, claims, timestamps
events   (run_id, seq) PK, type, step_id, step_name, step_kind, payload jsonb, lease_epoch,
         source ('trusted'|'untrusted'), taint text[], created_at
signals  (run_id, key) PK, step_id, kind, status ('pending'|'resolved'), request, decision,
         result, resolved_by, note, timeout_at, timestamps
workers  id PK, pid, host, started_at, last_heartbeat, active_runs
```

- `events` is the source of truth. `runs` is a projection of it plus the lease and queue columns,
  written in the same transaction as each append (ADR 0007).
- `seq` is dense per run (0..n-1). The primary key rejects a duplicate seq even if the fence failed.
- `step_id` is the deterministic position of the ctx call (section 4.2). Several events share a step
  id: `StepStarted`, `LlmCompleted`, and so on.
- `source` and `taint` are written now and unused until Phase 3: tools marked `untrustedOutput`
  produce events with `source='untrusted'` and `taint=['tool:<name>']`.
- Run status: `queued → running → (suspended ↔ queued → running)* → completed | failed | cancelled`.

## 4. Execution model

### 4.1 Journaling
A workflow is `defineWorkflow(name, version, async (ctx, input) => …)`. Each execution:

1. Loads all events and builds a **journal**: per step id, the recorded kind and name, how many
   times it started, its completion (if any), and approvals by signal key.
2. Calls the workflow function from the top.
3. For each ctx call, computes the step id and checks the journal:
   - completed → return the recorded value (or throw the recorded error) without doing anything;
   - recorded with a different kind or name → **non-determinism**: fail the run;
   - otherwise → execute live, append the result, return it.

Live and recorded results both go through a JSON round-trip, and errors thrown into workflow code
are always rebuilt from the journal (`StepFailedError`). So code sees the same values whether a
step ran just now or a week ago on another machine.

### 4.2 Step ids and concurrency
The top-level counter gives `1, 2, 3, …`. `ctx.parallel([...])` takes step id `n` and runs each
branch in its own scope: branch `i` numbers its calls `n/i:1`, `n/i:2`, …, and a nested block
extends the prefix (`n/i:3/0:1`). Ids therefore don't depend on how branches interleave at runtime. They depend only on
code structure. Raw `Promise.all` over ctx calls would assign ids in call order, which is
deterministic for synchronous call sites but fragile, so the docs steer authors to `ctx.parallel`.

Child run ids are derived from the parent's: `${runId}:${stepId}` with `/` replaced by `.`. Spawning
the same child twice after a crash hits the primary key and is a no-op (idempotent children).

### 4.3 Suspension (ADR 0006)
A ctx call that cannot complete yet (unresolved approval, unfinished child, timer longer than
`inlineSleepMaxMs` = 2 s) returns a promise that never resolves and registers in `blocked`. The
executor counts live operations; when `inFlight === 0 && blocked.size > 0` after the microtask queue
drains, no branch can progress, so it writes `RunSuspended` with the earliest wake time, and
`suspendRun` parks the run. Workflow code cannot catch this, and sibling branches keep running
until they also block.

### 4.4 Values, time and randomness
`ctx.now()`, `ctx.random()` and `ctx.uuid()` are synchronous. Live, they compute a value, return it
and queue a `ValueRecorded` append on the run's ordered append chain; on replay they return the
recorded value. Time comes from DB time at claim plus a monotonic local offset, never `Date.now()`.

### 4.5 LLM calls
`ctx.llm(name, req)` writes `StepStarted`, calls the provider with retries and backoff inside the
step (429, 5xx and timeouts retry; malformed tool JSON and truncation are returned as data for the
agent loop to handle), then writes `LlmCompleted` with the response, usage, cost and attempt count.
Only the final result completes the step.

### 4.6 Tools
`ctx.tool(tool, args)`: validate args with the tool's Zod schema (a `ToolArgsError` is
deterministic, so it is not journaled) → run **guards** (allow / deny / require_approval; non-allow
decisions are journaled as `PolicyDecision`) → run the **middleware chain** → execute with an
`idempotencyKey` of `runId:stepId`. This chain is where the Phase 3 firewall plugs in.

At-most-once tools write `StepStarted` first. A second execution that finds `StepStarted` without a
completion opens an `outcome_unknown` approval (signal key `<stepId>#unknown<n>`) instead of
retrying. The answers: `mark_done` (with the result), `retry`, `fail`.

## 5. Leasing and fencing (ADRs 0003, 0004)

**Claim.** One statement picks the oldest claimable run and takes it:

```sql
WITH candidate AS (
  SELECT id FROM runs
  WHERE status = 'queued'
     OR (status = 'running'   AND lease_expires_at < now())
     OR (status = 'suspended' AND wake_at IS NOT NULL AND wake_at <= now())
  ORDER BY created_at, id
  FOR UPDATE SKIP LOCKED
  LIMIT 1
)
UPDATE runs r SET status = 'running', lease_owner = $worker, lease_epoch = r.lease_epoch + 1,
  lease_expires_at = now() + $lease, wake_requested = false, claims = r.claims + 1
FROM candidate WHERE r.id = candidate.id
RETURNING r.*, now() AS db_now;
```

**Heartbeat** every lease/3: `UPDATE … SET lease_expires_at = now() + $lease WHERE id = $run AND
lease_epoch = $epoch AND status = 'running'`. Zero rows → the lease is gone; the execution stops.
The heartbeat also carries cancel requests back to the worker.

**Fenced append.** `SELECT … FOR UPDATE` on the run row, check `lease_epoch = $mine AND status =
'running'`, insert events at `next_seq`, insert any child runs and signals, update the projection,
NOTIFY. All one transaction.

**The zombie case:**

```mermaid
sequenceDiagram
  participant A as Worker A
  participant DB as Postgres
  participant B as Worker B
  A->>DB: claim run → epoch 1
  A->>DB: append (epoch 1) ✓
  Note over A: frozen (GC pause, VM stall)<br/>no heartbeats
  Note over DB: lease expires
  B->>DB: claim run → epoch 2
  B->>DB: append (epoch 2) ✓
  Note over A: wakes up, still thinks it owns the run
  A->>DB: append (epoch 1)
  DB-->>A: rejected: epoch 1 ≠ 2 (LeaseLostError)
  Note over A: abandons execution, no further writes
  B->>DB: append (epoch 2) ✓ … completes
```

The chaos harness and a dedicated integration test freeze a real worker process with
`Atomics.wait` to produce exactly this sequence.

## 6. Waiting: signals, children, timers, cancellation

- **Approvals** create a `signals` row in the same transaction as `ApprovalRequested`. Resolving it
  is a conditional `UPDATE … WHERE status = 'pending'`, so exactly one of two concurrent
  resolutions wins (a human click vs an approval timeout, two humans), and then wakes the run.
- **Children** are inserted in the same transaction as the parent's `ChildSpawned`. A child's
  terminal append wakes its parent in the same transaction.
- **Timers** record `TimerSet` with an absolute DB-time `wakeAt`. Short ones sleep in-process; long
  ones suspend with `wake_at`, and the claim query picks the run up when it is due.
- **Lost wakeups.** `wake()` sets `wake_requested = true` on a running run (or requeues a suspended
  one). `suspendRun` locks the row and requeues instead of suspending if `wake_requested` or
  `cancel_requested` is set. Both take the row lock, so a wake is either seen by the suspend or
  arrives after it and requeues the parked run.
- **Cancellation** sets `cancel_requested` and wakes the run. The executor writes `RunCancelled`
  and requests cancellation of its non-terminal children.

## 7. Failure-mode table

"Crash" means the worker process dies at that point (SIGKILL / power loss). In every row, another
worker claims the run after the lease expires (epoch +1) and re-executes from the top.

| Crash point | State in the log | What happens on resume |
|---|---|---|
| Before claim commits | nothing | run is still `queued`; claimed normally |
| After claim, before first append | epoch bumped, no new events | lease expires; next claim re-executes from the journal |
| Inside a step's function (before its completion is appended) | `StepStarted` only | step runs again (at-least-once). For an LLM call, that one call is re-issued |
| After the step's side effect, before its completion commits | `StepStarted` only | idempotent tool: runs again with the **same** idempotency key, and the receiver deduplicates. at-most-once tool: **not** re-run; opens an `outcome_unknown` approval |
| After the completion commits | completion recorded | step returns the recorded value; never re-run |
| During an LLM retry backoff | `StepStarted` only | the step restarts its retry sequence |
| After `ChildSpawned` + child row committed | both in one transaction | the child exists; the parent waits on it. Re-spawning is a primary-key no-op |
| After `ApprovalRequested` + signal row committed | both in one transaction | the approval is pending; the run waits for it |
| A human resolves an approval while the run is executing | signal resolved, `wake_requested = true` | `suspendRun` sees the flag and requeues instead of parking |
| During `RunSuspended` | the transaction either commits or not | committed: run parked with `wake_at`. Not committed: lease expires, run re-executed |
| Worker frozen past its lease, then resumes | new owner at epoch +1 | the zombie's next append, heartbeat or suspend is rejected; it abandons the execution |
| Database unreachable mid-run | appends fail | execution abandoned; the lease lapses; another worker resumes once the DB is back |
| Workflow code changed incompatibly | journal disagrees with code | `NonDeterminismError` at the first differing step; run fails with the step id |

## 8. Versioning

A run records `workflow_version` at creation, and workers execute it with that version's code. An
incompatible change (one that adds, removes or reorders ctx calls before a point some in-flight
run has reached) goes in a new version, and the old version stays registered until its runs
drain. `replayRecordedRun` executes current code against recorded fixture logs in CI. A change
that would break in-flight runs fails the replay test with the first diverging step id, before
deploy.

## 9. Replay and fork

**Replay** loads a recorded log into a store that throws on every write and providers that throw on
every call, runs the current code, and compares the produced step sequence and result with the log.

**Fork** creates a new run from step N of an existing one. It copies `RunStarted` and every step
whose completion came before the fork point, prefixed with a `RunForked` event naming the source
run and step. It can override the model, system prompt or temperature for named LLM steps. The
fork re-executes from step N live: earlier steps come from the copied journal, and later ones use
the override. This is the debugging workflow for agents ("what if the planner had used the bigger
model?"), and the Phase 2 eval loop builds on it.

## 10. Testing strategy

| Layer | What | Where |
|---|---|---|
| Store contract | 12 tests run against both the in-memory and Postgres stores: fencing, seq conflicts, claim ordering, projection = fold, conditional signal resolution | `packages/core/test/store-contract.ts` |
| Executor | 22 unit tests: replay, crash resume, values, determinism, swallowed suspend, LLM retries, at-most-once, guards, sleeps, approvals with timeout, children, parallel ids, lost wakeup, cancel propagation, zombie fencing, fork, replay | `packages/core/test/executor.test.ts` |
| Property | fast-check: random workflows crashed at a random write then resumed produce the same result and step sequence as a crash-free run, with no completed step repeated | `packages/chaos/test/crash-property.test.ts` |
| Process | real worker processes: kill -9 mid-run and another resumes; frozen zombie fenced | `packages/worker/test` |
| API | every route; SSE resume via `Last-Event-ID` | `packages/server/test` |
| Replay fixtures | recorded logs of the example replay against current code | `examples/research/test` |
| Chaos | 500 generated workflows, 6 worker processes, hundreds of kills, self-crashes and freezes; 12 invariants checked in SQL plus a fault-free oracle | `pnpm chaos`, [results](results/chaos.md) |

The chaos oracle is the strongest check. Every generated workflow is also run once on an
in-memory store with no faults, and every root run's result after chaos must equal that oracle
result.

## 11. Alternatives considered

| Instead of | Considered | Why not (here) |
|---|---|---|
| Building it | Temporal, Restate, Inngest, DBOS | This project's point is to build and test the core; see the README comparison for when to use them instead |
| Code-first journaling | Graph/state-machine definitions (LangGraph) | Agent loops are dynamic; a graph pushes control flow into config (ADR 0002) |
| Run-level leases | Step-level task queue | A queue round trip per step for no benefit at agent step rates (ADR 0003) |
| Lease epoch fence | TTL only, or ownership checks in code | Unbounded pauses exist; check-then-write races (ADR 0004) |
| Never-resolving promise | Exception sentinel | Catchable by user code; cancels parallel siblings (ADR 0006) |
| Postgres only | Redis queue + Postgres log | Loses single-transaction append + fence + projection (ADR 0001) |
| Synchronous projection | Async projector | Claim must never see stale status (ADR 0007) |
| SSE | WebSockets | One-way traffic; SSE has resume built in (ADR 0009) |

## 12. Known limitations

- **Quadratic LLM journal growth.** Each `LlmCompleted` stores its full request, so a long agent
  loop grows O(turns²). Fix: content-addressed message storage.
- **One commit per write.** On one laptop, throughput peaks at about 450 steps/s with 2 worker processes
  and then falls as workers compete with Postgres for CPU (see benchmarks; not profiled yet). Fix:
  batch appends from concurrent branches into one transaction, and profile the executor's CPU use.
- **Recovery latency ≈ lease TTL.** A dead worker is noticed only by lease expiry. Fix: worker
  liveness from the `workers` table plus an explicit "worker gone" takeover.
- **No step-level timeouts or per-step workers.** A single run is pinned to one process at a time.
- **No automatic retention.** Completed runs' events are kept forever.
