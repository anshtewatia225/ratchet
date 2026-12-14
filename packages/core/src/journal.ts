// Rebuilds per-step state from the event log. This is the "fold" in event sourcing.
import type { StepKind, StoredEvent } from './events.ts';

export interface ApprovalRecord {
  requested: Extract<StoredEvent, { type: 'ApprovalRequested' }>;
  resolved: Extract<StoredEvent, { type: 'ApprovalResolved' }> | null;
}

export interface StepRecord {
  stepId: string;
  name: string;
  kind: StepKind;
  events: StoredEvent[];
  /** How many times the step began executing (StepStarted count). */
  startedCount: number;
  /** The event that completes this step, if any. */
  completion: StoredEvent | null;
  timerSet: Extract<StoredEvent, { type: 'TimerSet' }> | null;
  childSpawned: Extract<StoredEvent, { type: 'ChildSpawned' }> | null;
  policy: Extract<StoredEvent, { type: 'PolicyDecision' }> | null;
  /** Keyed by signal key. */
  approvals: Map<string, ApprovalRecord>;
}

const COMPLETION_BY_KIND: Record<StepKind, ReadonlySet<StoredEvent['type']>> = {
  step: new Set(['StepCompleted', 'StepFailed']),
  llm: new Set(['LlmCompleted', 'StepFailed']),
  tool: new Set(['ToolCompleted', 'StepFailed']),
  value: new Set(['ValueRecorded']),
  sleep: new Set(['TimerFired']),
  approval: new Set(['ApprovalResolved']),
  child: new Set(['ChildCompleted']),
};

export function isCompletionFor(kind: StepKind, type: StoredEvent['type']): boolean {
  return COMPLETION_BY_KIND[kind].has(type);
}

export class Journal {
  readonly steps = new Map<string, StepRecord>();
  runStarted: Extract<StoredEvent, { type: 'RunStarted' }> | null = null;
  forked: Extract<StoredEvent, { type: 'RunForked' }> | null = null;
  terminal: StoredEvent | null = null;
  readonly taint = new Set<string>();
  lastSeq = -1;

  static from(events: StoredEvent[]): Journal {
    const j = new Journal();
    for (const e of events) j.add(e);
    return j;
  }

  add(e: StoredEvent): void {
    this.lastSeq = Math.max(this.lastSeq, e.seq);
    for (const t of e.taint) this.taint.add(t);
    switch (e.type) {
      case 'RunStarted':
        this.runStarted = e;
        return;
      case 'RunForked':
        this.forked = e;
        return;
      case 'RunCompleted':
      case 'RunFailed':
      case 'RunCancelled':
        this.terminal = e;
        return;
      case 'RunSuspended':
        return;
    }
    if (!e.stepId || !e.stepKind || e.stepName == null) return;
    let rec = this.steps.get(e.stepId);
    if (!rec) {
      rec = {
        stepId: e.stepId,
        name: e.stepName,
        kind: e.stepKind,
        events: [],
        startedCount: 0,
        completion: null,
        timerSet: null,
        childSpawned: null,
        policy: null,
        approvals: new Map(),
      };
      this.steps.set(e.stepId, rec);
    }
    rec.events.push(e);
    if (e.type === 'StepStarted') rec.startedCount++;
    if (e.type === 'TimerSet') rec.timerSet = e;
    if (e.type === 'ChildSpawned') rec.childSpawned = e;
    if (e.type === 'PolicyDecision') rec.policy = e;
    if (e.type === 'ApprovalRequested') {
      rec.approvals.set(e.payload.signalKey, { requested: e, resolved: null });
    }
    if (e.type === 'ApprovalResolved') {
      const a = rec.approvals.get(e.payload.signalKey);
      if (a) a.resolved = e;
    }
    if (isCompletionFor(rec.kind, e.type)) rec.completion = e;
  }

  get(stepId: string): StepRecord | undefined {
    return this.steps.get(stepId);
  }
}
