// Tools: typed, schema-validated side effects with declared delivery semantics.
import type { z } from 'zod';

export type ToolSemantics = 'idempotent' | 'at-most-once';

export interface ToolRunContext {
  runId: string;
  stepId: string;
  /** Deterministic key (`runId:stepId`). Pass it to external APIs so they can deduplicate. */
  idempotencyKey: string;
  attempt: number;
  signal: AbortSignal;
}

export interface ToolDefinition<A = unknown, R = unknown> {
  name: string;
  description: string;
  schema: z.ZodType<A>;
  /**
   * idempotent (default): re-executed if a crash happened after it started but before its result
   *   was recorded. Safe only if the effect is idempotent (use ctx.idempotencyKey).
   * at-most-once: never re-executed automatically. A crash in that window produces an
   *   `outcome_unknown` approval for a human to resolve.
   */
  semantics: ToolSemantics;
  /** Retries on thrown errors within one execution (idempotent tools only). Default 0. */
  retries?: number;
  /** Output comes from outside the trust boundary (web pages, issue text...). Marks events untrusted. */
  untrustedOutput?: boolean;
  run(args: A, ctx: ToolRunContext): Promise<R>;
}

export function defineTool<A, R>(def: ToolDefinition<A, R>): ToolDefinition<A, R> {
  return { retries: 0, ...def };
}

/** What a middleware or guard sees about a tool call. */
export interface ToolCall {
  runId: string;
  stepId: string;
  stepName: string;
  tool: ToolDefinition<unknown, unknown>;
  args: unknown;
  /** Taint labels accumulated by the run so far (populated by Phase 3). */
  taint: readonly string[];
}

/** Wraps tool execution (logging, metrics, redaction...). Must call next() to execute. */
export type ToolMiddleware = (call: ToolCall, next: () => Promise<unknown>) => Promise<unknown>;

export type GuardDecision =
  | { action: 'allow' }
  | { action: 'deny'; reason: string }
  | { action: 'require_approval'; reason: string };

/** Policy hook evaluated before a tool runs. Decisions other than allow are journaled. */
export type ToolGuard = (call: ToolCall) => GuardDecision | Promise<GuardDecision>;
