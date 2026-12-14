# ADR 0008: Kysely and raw SQL, no ORM

**Status:** accepted

## Context
The store's correctness lives in a few queries: the claim (`FOR UPDATE SKIP LOCKED` over three
kinds of claimable run), the fenced append, the conditional signal resolution. They need exact
control over locking clauses and transaction boundaries.

## Decision
`pg` for connections and transactions, Kysely for typed query building where it helps, raw SQL
for the claim and the fenced append. Migrations are plain SQL, versioned in code and applied under
an advisory lock.

## Alternatives
- **Prisma / TypeORM / Drizzle ORM layer.** Good for CRUD. Locking clauses and multi-statement
  invariants either are not expressible or hide behind escape hatches, and the generated SQL is
  harder to review.

## Consequences
- The queries that matter are short and readable in one file (`packages/store-pg/src/pg-store.ts`).
- Types for rows are written by hand and validated at the edges with Zod.
- `bigint` columns are parsed to JS numbers; seqs and epochs stay far below 2^53.
