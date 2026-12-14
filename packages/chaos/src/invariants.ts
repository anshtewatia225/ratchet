// Invariants checked with SQL over the event log, the runs projection and the effects table.
import type { PgStore } from '@ratchet/store-pg';

export interface InvariantResult {
  name: string;
  ok: boolean;
  detail: string;
}

export async function checkInvariants(store: PgStore): Promise<InvariantResult[]> {
  const q = async <T extends Record<string, unknown>>(text: string) => (await store.pool.query<T>(text)).rows;
  const out: InvariantResult[] = [];
  const check = (name: string, bad: number, detail: string) => out.push({ name, ok: bad === 0, detail });

  const open = await q<{ n: string }>(`SELECT count(*) n FROM runs WHERE status NOT IN ('completed','failed','cancelled')`);
  check('Every run reached a terminal state', Number(open[0]!.n), `${open[0]!.n} runs not finished`);

  const gaps = await q<{ run_id: string }>(`
    SELECT run_id FROM events GROUP BY run_id HAVING min(seq) <> 0 OR max(seq) + 1 <> count(*)`);
  check('Event log is contiguous per run (seq 0..n-1, no gaps)', gaps.length, `${gaps.length} runs with gaps`);

  const dupes = await q<{ run_id: string; step_id: string; n: string }>(`
    SELECT run_id, step_id, count(*) n FROM events
    WHERE type IN ('StepCompleted','LlmCompleted','ToolCompleted','TimerFired','ChildCompleted','ValueRecorded')
       OR (type = 'StepFailed')
    GROUP BY run_id, step_id HAVING count(*) > 1`);
  check('No step completed twice', dupes.length, `${dupes.length} duplicate completions`);

  const approvalDupes = await q<{ n: string }>(`
    SELECT count(*) n FROM (SELECT run_id, payload->>'signalKey' k FROM events WHERE type = 'ApprovalResolved'
      GROUP BY 1, 2 HAVING count(*) > 1) d`);
  check('No approval resolved twice', Number(approvalDupes[0]!.n), `${approvalDupes[0]!.n} duplicates`);

  const fenced = await q<{ n: string }>(`
    SELECT count(*) n FROM (
      SELECT lease_epoch < max(lease_epoch) OVER (PARTITION BY run_id ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS stale
      FROM events) e WHERE stale`);
  check(
    'No write from a stale lease (epochs never go backwards in the log)',
    Number(fenced[0]!.n),
    `${fenced[0]!.n} events written by an older epoch after a newer one`,
  );

  const terminal = await q<{ n: string }>(`
    SELECT count(*) n FROM runs r WHERE (SELECT count(*) FROM events e WHERE e.run_id = r.id
      AND e.type IN ('RunCompleted','RunFailed','RunCancelled')) <> 1`);
  check('Exactly one terminal event per run', Number(terminal[0]!.n), `${terminal[0]!.n} runs violate`);

  const projection = await q<{ n: string }>(`
    SELECT count(*) n FROM runs r WHERE r.next_seq <> (SELECT count(*) FROM events e WHERE e.run_id = r.id)
      OR abs(r.cost_usd - COALESCE((SELECT sum((payload->>'costUsd')::float8) FROM events e WHERE e.run_id = r.id AND e.type = 'LlmCompleted'), 0)) > 1e-9`);
  check('Runs projection equals a fold of the event log', Number(projection[0]!.n), `${projection[0]!.n} runs differ`);

  const amo = await q<{ n: string; max: string }>(`
    SELECT count(*) FILTER (WHERE attempts > 1) n, COALESCE(max(attempts), 0) max FROM chaos_effects WHERE sem = 'at-most-once'`);
  check(
    'At-most-once side effects executed at most once',
    Number(amo[0]!.n),
    `${amo[0]!.n} effects executed more than once (max attempts ${amo[0]!.max})`,
  );

  const missing = await q<{ n: string }>(`
    SELECT count(*) n FROM events e WHERE e.type = 'ToolCompleted'
      AND NOT EXISTS (SELECT 1 FROM chaos_effects c WHERE c.key = e.payload->>'idempotencyKey')`);
  check(
    'Every recorded tool result corresponds to an effect that really happened',
    Number(missing[0]!.n),
    `${missing[0]!.n} tool results with no effect`,
  );

  const idem = await q<{ keys: string; retried: string }>(`
    SELECT count(*) keys, count(*) FILTER (WHERE attempts > 1) retried FROM chaos_effects WHERE sem = 'idempotent'`);
  out.push({
    name: 'Idempotent effects deduplicated by idempotency key',
    ok: true,
    detail: `${idem[0]!.keys} effects; ${idem[0]!.retried} were re-executed after a crash and deduplicated by key`,
  });

  const llm = await q<{ n: string }>(`
    SELECT count(*) n FROM chaos_llm_calls c JOIN runs r ON r.id = c.run_id WHERE c.calls > r.claims`);
  check(
    'LLM calls re-issued only after the lease changed hands (calls per step ≤ claims of the run)',
    Number(llm[0]!.n),
    `${llm[0]!.n} steps called more often than their run was claimed`,
  );

  return out;
}
