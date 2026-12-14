# ADR 0007: Update the runs projection in the append transaction

**Status:** accepted

## Context
The event log is the source of truth, but the API and the claim query need fast answers: status,
cost, tokens, wake time. Those live on the `runs` row, which is a projection (fold) of the events.

## Decision
`appendEvents` folds the new events into the run record with the same pure `project()` function
both stores use, and writes the row in the same transaction as the events. No background
projector, no eventual consistency.

## Alternatives
- **Async projector reading the log.** Standard CQRS. It introduces lag, and the claim query must
  never read a stale status: a run that just suspended must not look `running`.
- **Compute on read.** Folding every run's log for a runs list is too slow beyond a few hundred runs.

## Consequences
- The `runs` row can never disagree with the log (semantics G9). A test folds the full log and
  compares it with the stored row after random workloads.
- Every append writes two tables. The overhead benchmark includes that cost.
- Changing the projection needs a backfill migration, because historical rows are not recomputed
  automatically.
