# ADR 0005: At-least-once by default, at-most-once per tool

**Status:** accepted

## Context
Between "a side effect happened" and "its result was recorded" there is always a gap. A crash in
that gap leaves the runtime unable to know whether the effect happened. No design removes the
gap; it can only choose which way to fail.

## Decision
- Steps and tools are **at-least-once** by default: if the result was not recorded, run again.
  Each call gets a stable idempotency key (`runId:stepId`) so receivers can deduplicate.
- A tool may declare **at-most-once**. The runtime records `StepStarted` before calling it. If a
  later execution finds it started but not completed, it does not retry. It opens an
  `outcome_unknown` approval with three answers: *mark done* (with a result), *retry*, *fail*.
- LLM calls are at-least-once. A re-issued call costs money but changes nothing outside.

## Alternatives
- **Exactly-once claims.** Not achievable for arbitrary external systems; achievable only with
  the receiver's cooperation, which is what the idempotency key provides.
- **At-most-once everywhere.** Every crash during any step would need a human.
- **Two-phase commit with external systems.** They do not support it.

## Consequences
- Authors must think about each tool once and declare it. The default is the safe-for-reads one.
- The chaos harness checks both halves: idempotent tools apply each key exactly once at the
  receiver; at-most-once tools are applied at most once, with any uncertainty surfaced as an
  approval rather than a duplicate.
