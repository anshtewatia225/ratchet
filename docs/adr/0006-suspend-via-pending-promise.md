# ADR 0006: Suspend with a never-resolving promise and quiescence detection

**Status:** accepted (supersedes the planned "suspend via exception")

## Context
When a workflow waits on something that is not ready (an approval, a child, a long timer), the
execution must stop so the worker can release the lease. The plan was to throw a `Suspend`
sentinel out of the ctx call.

Building it showed two problems with throwing:
1. **User code can swallow it.** `try { await ctx.waitForApproval(...) } catch { fallback() }` is
   normal code. The sentinel lands in the catch, and the workflow carries on down a path that was
   never meant to run, possibly calling tools.
2. **Parallel branches.** In `ctx.parallel`, one branch blocking must not cancel its siblings that
   can still make progress. An exception rejects `Promise.all` immediately.

## Decision
A blocked ctx call returns a promise that never resolves and registers itself in a `blocked` set.
The executor tracks in-flight live work. After each settle, it checks in a `setImmediate` (after
microtasks drain) whether `inFlight === 0 && blocked.size > 0`. If so, the run is quiescent: no
branch can progress. The executor records `RunSuspended` with the earliest wake time and releases
the lease. The workflow's promise chain is abandoned and garbage-collected.

Fatal conditions (non-determinism, lost lease, store failure) are also handled out-of-band: they
stop the execution directly and are never thrown into workflow code, so they cannot be caught.

## Alternatives
- **Exception sentinel + detecting a swallowed one.** Detection is possible (fail if any ctx call
  happens after a suspend), but by then user code has already run a fallback path, and in
  parallel blocks a sibling's progress is lost.
- **Generators (`yield ctx.step(...)`).** Gives the runtime full control of the stack, but forces
  a non-standard style on every workflow and breaks ordinary async helpers.

## Consequences
- Suspension cannot be caught, and parallel siblings run until they also block or finish.
- Code after an `await` on a blocked call simply never runs in that execution; it runs on the next
  execution, after replay.
- Correctness depends on the in-flight counter covering every live operation; tests cover sleeps,
  approvals, children and parallel blocks, and a test asserts that a `try/catch` around a wait
  does not change behavior.
