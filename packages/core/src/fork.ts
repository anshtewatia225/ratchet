// Fork: a new run that reuses a source run's results up to a step, then executes live from there
// (optionally with LLM overrides). Only steps that COMPLETED before the fork point are copied;
// anything in progress (started tool, pending approval, running child, unfired timer) re-executes
// in the fork. Steps at and after the fork point touch the real world again.
import { randomUUID } from 'node:crypto';
import type { NewEvent, StoredEvent } from './events.ts';
import { Journal } from './journal.ts';
import type { RunOverrides, RunRecord, Store } from './store.ts';

export interface ForkOptions {
  overrides?: RunOverrides;
  newRunId?: string;
}

export function forkEvents(events: StoredEvent[], fromStepId: string): StoredEvent[] {
  const first = events.find((e) => e.stepId === fromStepId);
  if (!first) throw new Error(`step ${fromStepId} not found in the source run`);
  const cut = first.seq;
  const journal = Journal.from(events);
  const keep = new Set(
    [...journal.steps.values()]
      .filter((s) => s.completion !== null && s.completion.seq < cut)
      .map((s) => s.stepId),
  );
  return events.filter(
    (e) => e.seq < cut && (e.type === 'RunStarted' || (e.stepId !== null && keep.has(e.stepId))),
  );
}

export async function forkRun(
  store: Store,
  sourceRunId: string,
  fromStepId: string,
  opts: ForkOptions = {},
): Promise<RunRecord> {
  const source = await store.getRun(sourceRunId);
  if (!source) throw new Error(`run ${sourceRunId} not found`);
  const events = await store.loadEvents(sourceRunId);
  const copied = forkEvents(events, fromStepId);
  const id = opts.newRunId ?? `fork-${randomUUID()}`;
  const initial: NewEvent[] = [
    {
      type: 'RunForked',
      payload: { sourceRunId, fromStepId, copiedEvents: copied.length, overrides: opts.overrides ?? null },
    },
    ...copied.map(
      ({ type, payload, stepId, stepName, stepKind, source: src, taint }) =>
        ({ type, payload, stepId, stepName, stepKind, source: src, taint }) as NewEvent,
    ),
  ];
  return store.createRun(
    {
      id,
      parentRunId: null,
      rootRunId: id,
      workflow: source.workflow,
      workflowVersion: source.workflowVersion,
      input: source.input,
      forkedFromRunId: sourceRunId,
      forkedFromStepId: fromStepId,
      overrides: opts.overrides ?? null,
    },
    initial,
  );
}
