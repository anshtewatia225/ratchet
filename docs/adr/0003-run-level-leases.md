# ADR 0003: Lease whole runs, journal individual steps

**Status:** accepted

## Context
Something must decide which worker executes which piece of work. Granularity matters: a step-level
queue lets steps of one run go to different workers; a run-level lease pins one run to one worker
at a time.

## Decision
A worker leases a whole run (`lease_owner`, `lease_expires_at`, `lease_epoch` on the `runs` row),
executes as far as it can, and releases on completion, failure or suspension. Steps are the unit
of journaling, not of scheduling. Parallelism across runs comes from many runs; parallelism inside
one run comes from `ctx.parallel` (concurrent promises in one worker) and from child runs (separate
leases, any worker).

## Alternatives
- **Step-level tasks (Temporal activities).** Better isolation and per-step retries on other
  machines, but every step becomes a queue round trip, and the workflow must be re-run on each
  completion anyway to find the next step.
- **Sticky sessions with no lease.** No way to detect a dead worker.

## Consequences
- One claim, then many steps with zero queue traffic. Per-step overhead is one append transaction.
- A dead worker stalls its runs for up to one lease TTL. The recovery benchmark measures this.
- Heavy fan-out should use child runs, which spread across workers.
- Lease expiry is judged by database time only, so worker clock skew cannot cause double ownership.
