# ADR 0002: Code-first journaling instead of an explicit state machine

**Status:** accepted

## Context
Agent workflows are loops with data-dependent branching: the model decides which tool to call and
how many turns to take. A durable runtime has to resume such a loop in the middle after a crash.

## Decision
Workflows are plain async functions. On every execution the function runs from the top. Each
`ctx.*` call gets a deterministic step id from its position in the code path. If the journal holds
a completion for that id, the call returns the recorded value immediately; otherwise it executes
and appends the result. The same model as Temporal, Restate and DBOS.

## Alternatives
- **Explicit graph / state machine (LangGraph, Step Functions).** Resuming is easy (store the
  current node), but loops and dynamic fan-out must be encoded as graph structure, and the code
  people write stops looking like the agent they have in mind.
- **Snapshot the process (CRIU-style) or serialize closures.** Not portable, and closures over
  sockets and handles cannot be serialized.
- **Checkpoint user-chosen state.** Puts the burden of picking what to save on the author, and
  any forgotten variable is a silent bug.

## Consequences
- Workflow code must be deterministic between ctx calls (semantics N2). The runtime detects
  violations by checking that each recorded step's name and kind match the call at that id.
- Resume cost is O(steps) in-memory lookups per execution, with no I/O for completed steps.
- Code changes to in-flight runs need versioning, and replay tests make incompatible changes
  visible before deploy.
- Concurrency inside a workflow needs scoped ids (`ctx.parallel`), because call order inside
  `Promise.all` is not something code should rely on for identity.
