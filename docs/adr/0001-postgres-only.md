# ADR 0001: Postgres is the only infrastructure

**Status:** accepted

## Context
A durable runtime needs three things: an append-only log, a work queue with leases, and a way to
wake idle workers. The usual production answer uses three systems (a database, Kafka or a log
service, Redis or SQS). Each extra system adds a failure mode that crosses system boundaries:
the log says one thing and the queue says another.

## Decision
Postgres holds everything: the event log (`events`), the queue and leases (`runs`), signals
(`signals`) and worker liveness (`workers`). `FOR UPDATE SKIP LOCKED` is the queue primitive.
`LISTEN/NOTIFY` is the wake-up hint, with polling as the fallback.

## Alternatives
- **Redis for the queue, Postgres for the log.** Faster claims, but an append and a lease change
  can no longer share a transaction, so fencing needs a distributed protocol instead of a `WHERE`.
- **Kafka or a log service for events.** Better for very high write rates. Adds partition
  management and makes "read one run's history" a scan instead of an index lookup.
- **SQLite.** No concurrent writers across processes, and no `SKIP LOCKED`.

## Consequences
- Every invariant that crosses log and queue is one transaction: append + epoch check + projection.
- Throughput is bounded by a single Postgres primary. Benchmarks report where that limit sits.
  Fine for agent workloads, where one LLM call costs about a thousand times more than one append.
- `NOTIFY` is lossy (dropped while a listener reconnects), so correctness never depends on it.
- Local development runs a real Postgres without Docker or admin rights via `embedded-postgres`.
