// The event log is the source of truth. Every row in `events` is one of these.
// Step-scoped events carry stepId / stepName / stepKind so the journal can be rebuilt by step.
import { z } from 'zod';

export const StepKind = z.enum(['step', 'llm', 'tool', 'value', 'sleep', 'approval', 'child']);
export type StepKind = z.infer<typeof StepKind>;

export const Source = z.enum(['trusted', 'untrusted']);
export type Source = z.infer<typeof Source>;

const SerializedErrorSchema = z.object({
  name: z.string(),
  message: z.string(),
  data: z.unknown().optional(),
});

export const Usage = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  /** Input tokens served from the provider's prompt cache (a subset of inputTokens). */
  cachedInputTokens: z.number().optional(),
  /** Cost as reported by the provider (e.g. OpenRouter usage accounting). Preferred over price tables. */
  costUsd: z.number().optional(),
});
export type Usage = z.infer<typeof Usage>;

export const ApprovalDecision = z.enum(['approve', 'reject', 'timeout', 'retry', 'mark_done', 'fail']);
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;

export const ApprovalKind = z.enum(['manual', 'outcome_unknown', 'policy']);
export type ApprovalKind = z.infer<typeof ApprovalKind>;

const payloads = {
  RunStarted: z.object({ workflow: z.string(), version: z.number(), input: z.unknown() }),
  RunForked: z.object({
    sourceRunId: z.string(),
    fromStepId: z.string(),
    copiedEvents: z.number(),
    overrides: z.unknown().optional(),
  }),
  StepStarted: z.object({ attempt: z.number().optional() }),
  StepCompleted: z.object({ result: z.unknown(), durationMs: z.number(), attempts: z.number() }),
  StepFailed: z.object({ error: SerializedErrorSchema, durationMs: z.number(), attempts: z.number() }),
  LlmCompleted: z.object({
    provider: z.string(),
    model: z.string(),
    request: z.unknown(),
    response: z.unknown(),
    usage: Usage,
    costUsd: z.number(),
    latencyMs: z.number(),
    attempts: z.number(),
    attemptErrors: z.array(z.string()),
  }),
  ToolCompleted: z.object({
    tool: z.string(),
    args: z.unknown(),
    result: z.unknown(),
    durationMs: z.number(),
    attempts: z.number(),
    idempotencyKey: z.string(),
    semantics: z.enum(['idempotent', 'at-most-once']),
    resolvedManually: z.boolean().optional(),
  }),
  ValueRecorded: z.object({ kind: z.enum(['now', 'random', 'uuid']), value: z.unknown() }),
  TimerSet: z.object({ wakeAt: z.string(), durationMs: z.number() }),
  TimerFired: z.object({}),
  ApprovalRequested: z.object({
    /** Signal row key. Usually the step id; tool steps may have several (policy, outcome_unknown). */
    signalKey: z.string(),
    kind: ApprovalKind,
    reason: z.string(),
    payload: z.unknown(),
    timeoutAt: z.string().nullable(),
  }),
  ApprovalResolved: z.object({
    signalKey: z.string(),
    decision: ApprovalDecision,
    by: z.string().nullable(),
    note: z.string().nullable(),
    result: z.unknown().optional(),
  }),
  ChildSpawned: z.object({ childRunId: z.string(), workflow: z.string(), input: z.unknown() }),
  ChildCompleted: z.object({
    childRunId: z.string(),
    status: z.enum(['completed', 'failed', 'cancelled']),
    result: z.unknown().optional(),
    error: SerializedErrorSchema.optional(),
  }),
  PolicyDecision: z.object({
    tool: z.string(),
    decision: z.enum(['allow', 'deny', 'require_approval']),
    reason: z.string(),
  }),
  RunSuspended: z.object({ waitingOn: z.array(z.string()), wakeAt: z.string().nullable() }),
  RunCompleted: z.object({ result: z.unknown() }),
  RunFailed: z.object({ error: SerializedErrorSchema }),
  RunCancelled: z.object({ reason: z.string() }),
} as const;

export type EventType = keyof typeof payloads;
export const EVENT_TYPES = Object.keys(payloads) as EventType[];
export type PayloadOf<T extends EventType> = z.infer<(typeof payloads)[T]>;

export const TERMINAL_EVENT_TYPES: ReadonlySet<EventType> = new Set([
  'RunCompleted',
  'RunFailed',
  'RunCancelled',
]);

/** An event the executor wants to append. seq/epoch/createdAt are assigned by the store. */
export type NewEvent = {
  [T in EventType]: {
    type: T;
    payload: PayloadOf<T>;
    stepId?: string | null;
    stepName?: string | null;
    stepKind?: StepKind | null;
    source?: Source;
    taint?: string[];
  };
}[EventType];

export type StoredEvent = NewEvent & {
  runId: string;
  seq: number;
  stepId: string | null;
  stepName: string | null;
  stepKind: StepKind | null;
  leaseEpoch: number;
  source: Source;
  taint: string[];
  createdAt: string;
};

const baseStored = {
  runId: z.string(),
  seq: z.number().int().nonnegative(),
  stepId: z.string().nullable(),
  stepName: z.string().nullable(),
  stepKind: StepKind.nullable(),
  leaseEpoch: z.number().int(),
  source: Source,
  taint: z.array(z.string()),
  createdAt: z.string(),
};

export const StoredEventSchema = z.discriminatedUnion(
  'type',
  EVENT_TYPES.map((t) => z.object({ ...baseStored, type: z.literal(t), payload: payloads[t] })) as unknown as [
    z.ZodObject<z.ZodRawShape>,
    ...z.ZodObject<z.ZodRawShape>[],
  ],
);

/** Validates an event read back from storage. Throws on schema drift. */
export function parseStoredEvent(raw: unknown): StoredEvent {
  return StoredEventSchema.parse(raw) as unknown as StoredEvent;
}

export function isTerminalEvent(e: { type: EventType }): boolean {
  return TERMINAL_EVENT_TYPES.has(e.type);
}
