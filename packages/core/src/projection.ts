// The `runs` row is a projection of the event log, updated in the same transaction as each append.
// Both stores use this one function, so the projection logic cannot drift between them.
import type { StoredEvent } from './events.ts';
import type { RunRecord } from './store.ts';

export function project(run: RunRecord, events: StoredEvent[], nowIso: string): RunRecord {
  const r: RunRecord = { ...run };
  for (const e of events) {
    r.nextSeq = Math.max(r.nextSeq, e.seq + 1);
    switch (e.type) {
      case 'LlmCompleted':
        r.costUsd += e.payload.costUsd;
        r.inputTokens += e.payload.usage.inputTokens;
        r.outputTokens += e.payload.usage.outputTokens;
        r.llmCalls += 1;
        break;
      case 'RunCompleted':
        Object.assign(r, terminal('completed', nowIso), { result: e.payload.result });
        break;
      case 'RunFailed':
        Object.assign(r, terminal('failed', nowIso), { error: e.payload.error });
        break;
      case 'RunCancelled':
        Object.assign(r, terminal('cancelled', nowIso), {
          error: { name: 'Cancelled', message: e.payload.reason },
        });
        break;
    }
  }
  r.updatedAt = nowIso;
  return r;
}

function terminal(status: RunRecord['status'], nowIso: string): Partial<RunRecord> {
  return {
    status,
    completedAt: nowIso,
    leaseOwner: null,
    leaseExpiresAt: null,
    wakeAt: null,
    wakeRequested: false,
  };
}

/** Fresh run record (status queued) from a NewRun. */
export function newRunRecord(
  run: import('./store.ts').NewRun,
  nowIso: string,
): RunRecord {
  return {
    id: run.id,
    parentRunId: run.parentRunId ?? null,
    rootRunId: run.rootRunId ?? run.id,
    workflow: run.workflow,
    workflowVersion: run.workflowVersion,
    input: run.input ?? null,
    status: 'queued',
    leaseOwner: null,
    leaseEpoch: 0,
    leaseExpiresAt: null,
    wakeAt: null,
    wakeRequested: false,
    cancelRequested: false,
    nextSeq: 0,
    forkedFromRunId: run.forkedFromRunId ?? null,
    forkedFromStepId: run.forkedFromStepId ?? null,
    overrides: run.overrides ?? null,
    result: null,
    error: null,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    llmCalls: 0,
    claims: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
    completedAt: null,
  };
}
