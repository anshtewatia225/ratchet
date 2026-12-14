# ADR 0004: Fence every write with the lease epoch

**Status:** accepted

## Context
Leases expire. A worker that pauses (GC, a laptop lid, a frozen VM, a slow network) can wake after
its lease expired and another worker took over, still believing it owns the run. Heartbeats do not
fix this: the paused worker cannot heartbeat, and when it wakes it may complete one more write
before its next heartbeat fails. This is the classic case from Kleppmann's "How to do distributed
locking".

## Decision
Every claim increments `runs.lease_epoch` and hands the new value to the worker. Every append runs
in a transaction that locks the run row (`SELECT … FOR UPDATE`) and checks
`lease_epoch = $mine AND status = 'running'`. A mismatch throws `LeaseLostError`; the executor then
abandons the execution and makes no further writes. Each event also stores the epoch it was
written under, so the chaos checker can prove that no stale write ever landed.

## Alternatives
- **Check ownership in application code before writing.** A race: the check and the write are
  separate moments.
- **Rely on lease TTL alone.** Assumes bounded pauses, and nothing bounds them.
- **Compare-and-swap on seq only.** Detects concurrent appends but not a zombie writing the "next"
  seq after the new owner was assigned but before it wrote anything.

## Consequences
- A zombie's side effects outside the database (an HTTP call already in flight) still happen; only
  its journal writes are blocked. That is why tools need idempotency keys or at-most-once handling.
- Appends serialize per run on the row lock. Different runs do not contend.
- The zombie test freezes a real worker process with `Atomics.wait` (Windows has no SIGSTOP) and
  asserts the rejection.
