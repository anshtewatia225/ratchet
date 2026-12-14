// Replay testing: run the CURRENT workflow code against a RECORDED event log with no store, no
// providers and no tools. Every ctx call must be answered from the journal. If the code would
// make a different call, or end differently, the replay fails at the first diverging step.
// Use it in CI to catch workflow changes that would break in-flight runs.
import { isDeepStrictEqual } from 'node:util';
import { isTerminalEvent, type StoredEvent } from './events.ts';
import { RunExecution } from './executor.ts';
import { newRunRecord } from './projection.ts';
import type { Store } from './store.ts';
import type { Registry } from './workflow.ts';

export interface RecordedRun {
  run: { id: string; workflow: string; workflowVersion: number; input: unknown; rootRunId?: string };
  events: StoredEvent[];
}

export interface ReplayReport {
  ok: boolean;
  runId: string;
  outcome: string;
  detail?: string;
}

const noStore = new Proxy({} as Store, {
  get: (_t, prop) => () => {
    throw new Error(`replay must not touch the store (called ${String(prop)})`);
  },
});

export async function replayRecordedRun(registry: Registry, rec: RecordedRun): Promise<ReplayReport> {
  const last = rec.events[rec.events.length - 1];
  const run = {
    ...newRunRecord(
      {
        id: rec.run.id,
        workflow: rec.run.workflow,
        workflowVersion: rec.run.workflowVersion,
        input: rec.run.input,
        rootRunId: rec.run.rootRunId ?? rec.run.id,
      },
      last?.createdAt ?? new Date(0).toISOString(),
    ),
    status: 'running' as const,
    leaseEpoch: 1,
  };
  const exec = new RunExecution(
    { store: noStore, registry },
    { run, dbNow: last?.createdAt ?? new Date(0).toISOString() },
    'replay',
    // The code must reproduce the ending itself, so the recorded ending is withheld.
    rec.events.filter((e) => !isTerminalEvent(e)),
  );
  const outcome = await exec.start().then(() => exec.outcome);
  const recordedTerminal = rec.events.find(
    (e) => e.type === 'RunCompleted' || e.type === 'RunFailed' || e.type === 'RunCancelled',
  );
  const produced = outcome.replayTerminal ?? null;
  const base = { runId: rec.run.id, outcome: outcome.status };

  if (outcome.error && ['NonDeterminismError', 'ReplayDivergenceError'].includes(outcome.error.name)) {
    return { ...base, ok: false, detail: outcome.error.message };
  }
  if (!recordedTerminal) {
    return outcome.status === 'suspended'
      ? { ...base, ok: true }
      : { ...base, ok: false, detail: `recorded run had not finished, replay ended ${outcome.status}` };
  }
  if (recordedTerminal.type === 'RunCancelled') {
    // Cancellation is external input, not a function of the code; the replay only checks it
    // reached the same point without diverging.
    return { ...base, ok: true };
  }
  if (!produced || produced.type !== recordedTerminal.type) {
    return {
      ...base,
      ok: false,
      detail: `recorded ${recordedTerminal.type}, replay produced ${produced?.type ?? outcome.status}`,
    };
  }
  if (!isDeepStrictEqual(produced.payload, recordedTerminal.payload)) {
    return { ...base, ok: false, detail: `terminal payload differs from the recording` };
  }
  return { ...base, ok: true };
}
