// Turns a run's event log into timeline rows (one per step) plus markers for lease changes.
import type { StoredEvent } from './api.ts';

export type StepState = 'done' | 'failed' | 'running' | 'waiting';

export interface StepRow {
  kind: 'step';
  stepId: string;
  name: string;
  stepKind: string;
  state: StepState;
  start: number;
  end: number | null;
  durationMs?: number;
  attempts?: number;
  tokens?: number;
  costUsd?: number;
  model?: string;
  epochs: number[];
  reused: boolean;
  untrusted: boolean;
  note?: string;
  events: StoredEvent[];
}

export interface MarkerRow {
  kind: 'marker';
  at: number;
  tone: 'info' | 'warn' | 'good' | 'bad';
  label: string;
}

export type Row = StepRow | MarkerRow;

const COMPLETION: Record<string, string[]> = {
  step: ['StepCompleted', 'StepFailed'],
  llm: ['LlmCompleted', 'StepFailed'],
  tool: ['ToolCompleted', 'StepFailed'],
  value: ['ValueRecorded'],
  sleep: ['TimerFired'],
  approval: ['ApprovalResolved'],
  child: ['ChildCompleted'],
};

export function buildTimeline(events: StoredEvent[]): { rows: Row[]; t0: number; t1: number } {
  const t0 = events.length ? Date.parse(events[0]!.createdAt) : Date.now();
  const rows: Row[] = [];
  const byStep = new Map<string, StepRow>();
  const forked = events.find((e) => e.type === 'RunForked');
  const reusedUntil = forked ? (forked.payload as { copiedEvents: number }).copiedEvents : 0;
  let lastEpoch = 0;
  let prev: StoredEvent | undefined;

  for (const e of events) {
    const at = Date.parse(e.createdAt);
    if (e.leaseEpoch > lastEpoch && lastEpoch > 0 && e.type !== 'RunForked') {
      const afterWait = prev?.type === 'RunSuspended';
      rows.push({
        kind: 'marker',
        at,
        tone: afterWait ? 'info' : 'warn',
        label: afterWait
          ? `Resumed after waiting (lease epoch ${e.leaseEpoch})`
          : `Worker lost: run taken over by another worker (lease epoch ${e.leaseEpoch}). Completed steps were not re-run.`,
      });
    }
    if (e.leaseEpoch > 0) lastEpoch = Math.max(lastEpoch, e.leaseEpoch);
    prev = e;

    if (e.type === 'RunForked') {
      const p = e.payload as { sourceRunId: string; fromStepId: string; copiedEvents: number };
      rows.push({
        kind: 'marker',
        at,
        tone: 'info',
        label: `Forked from ${p.sourceRunId} at step ${p.fromStepId}: ${p.copiedEvents} journaled events reused`,
      });
      continue;
    }
    if (e.type === 'RunSuspended') {
      const p = e.payload as { waitingOn: string[]; wakeAt: string | null };
      rows.push({
        kind: 'marker',
        at,
        tone: 'info',
        label: `Suspended, lease released. Waiting on ${p.waitingOn.join(', ')}${p.wakeAt ? ` until ${new Date(p.wakeAt).toLocaleTimeString()}` : ''}`,
      });
      continue;
    }
    if (e.type === 'RunCompleted') rows.push({ kind: 'marker', at, tone: 'good', label: 'Run completed' });
    if (e.type === 'RunFailed') {
      rows.push({ kind: 'marker', at, tone: 'bad', label: `Run failed: ${(e.payload as { error: { message: string } }).error.message}` });
    }
    if (e.type === 'RunCancelled') rows.push({ kind: 'marker', at, tone: 'bad', label: 'Run cancelled' });
    if (!e.stepId || !e.stepKind) continue;

    let row = byStep.get(e.stepId);
    if (!row) {
      row = {
        kind: 'step',
        stepId: e.stepId,
        name: e.stepName ?? e.stepId,
        stepKind: e.stepKind,
        state: 'running',
        start: at,
        end: null,
        epochs: [],
        reused: e.seq <= reusedUntil,
        untrusted: false,
        events: [],
      };
      byStep.set(e.stepId, row);
      rows.push(row);
    }
    row.events.push(e);
    if (!row.epochs.includes(e.leaseEpoch)) row.epochs.push(e.leaseEpoch);
    if (e.source === 'untrusted') row.untrusted = true;
    const p = e.payload as Record<string, unknown>;
    if (e.type === 'ApprovalRequested' || e.type === 'TimerSet' || e.type === 'ChildSpawned') row.state = 'waiting';
    if (e.type === 'PolicyDecision') row.note = `policy: ${p.decision} (${p.reason})`;
    if (COMPLETION[row.stepKind]?.includes(e.type)) {
      row.end = at;
      row.state = e.type === 'StepFailed' || (e.type === 'ChildCompleted' && p.status !== 'completed') ? 'failed' : 'done';
      if (typeof p.durationMs === 'number') row.durationMs = p.durationMs;
      if (typeof p.latencyMs === 'number') row.durationMs = p.latencyMs;
      if (typeof p.attempts === 'number') row.attempts = p.attempts;
      if (e.type === 'LlmCompleted') {
        const u = p.usage as { inputTokens: number; outputTokens: number };
        row.tokens = u.inputTokens + u.outputTokens;
        row.costUsd = p.costUsd as number;
        row.model = p.model as string;
      }
      if (e.type === 'ApprovalResolved') row.note = `${p.decision}${p.by ? ` by ${p.by}` : ''}`;
      if (e.type === 'ToolCompleted' && p.resolvedManually) row.note = 'outcome confirmed by a human';
    }
  }
  const t1 = Math.max(Date.now(), ...events.map((e) => Date.parse(e.createdAt)));
  return { rows, t0, t1 };
}
