// The API workflow code is written against. Every method is a journaled, replayable operation.
import type { LlmRequest, LlmResponse } from './llm.ts';
import type { ToolDefinition } from './tool.ts';
import type { ApprovalDecision } from './events.ts';

export interface StepFnContext {
  attempt: number;
  signal: AbortSignal;
}

export interface StepOptions {
  /** Retries within one execution on thrown errors. Default 0. */
  retries?: number;
  backoffMs?: number;
}

export interface ApprovalResult<D = unknown> {
  approved: boolean;
  decision: ApprovalDecision;
  by: string | null;
  note: string | null;
  data: D | undefined;
}

export interface WorkflowContext {
  readonly runId: string;
  readonly rootRunId: string;
  readonly workflow: string;

  /** Runs fn once; on resume its recorded result is returned instead. Result must be JSON. */
  step<T>(name: string, fn: (s: StepFnContext) => Promise<T>, opts?: StepOptions): Promise<T>;

  /** An LLM call. Retries transient provider errors inside the step; the response is journaled. */
  llm(name: string, req: LlmRequest): Promise<LlmResponse>;

  /** A tool call with schema validation, policy guards, middleware and declared semantics. */
  tool<A, R>(tool: ToolDefinition<A, R>, args: A, opts?: { name?: string }): Promise<R>;

  /** Durable sleep. Short sleeps wait in-process; long ones suspend the run and free the worker. */
  sleep(name: string, ms: number): Promise<void>;

  /** Suspends until a human (or system) resolves the approval, or the timeout passes. */
  waitForApproval<D = unknown>(
    name: string,
    payload: unknown,
    opts?: { timeoutMs?: number; reason?: string },
  ): Promise<ApprovalResult<D>>;

  /** Spawns a child run (deterministic id) and waits for its result. */
  child<O = unknown>(
    name: string,
    workflow: string,
    input: unknown,
    opts?: { version?: number },
  ): Promise<O>;

  /**
   * Runs branches concurrently. Each branch gets its own step-id scope, so ids are deterministic
   * however the branches interleave. Waits for every branch to settle, then returns the results
   * in order or throws the first error by branch index.
   */
  parallel<T>(branches: Array<(ctx: WorkflowContext) => Promise<T>>): Promise<T[]>;

  /** Recorded current time (DB clock). Use instead of Date.now(). */
  now(): Date;
  /** Recorded random number. Use instead of Math.random(). */
  random(): number;
  /** Recorded UUID. Use instead of crypto.randomUUID(). */
  uuid(): string;
}
