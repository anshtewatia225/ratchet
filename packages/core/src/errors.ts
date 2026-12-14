// Error types. Some are "fatal": the executor handles them out-of-band, so workflow code
// cannot swallow them with try/catch (see docs/adr/0006).

export interface SerializedError {
  name: string;
  message: string;
  data?: unknown;
}

export class RatchetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The run's lease was taken over by another worker (our epoch is stale). Fatal. */
export class LeaseLostError extends RatchetError {
  constructor(
    readonly runId: string,
    readonly epoch: number,
  ) {
    super(`lease lost for run ${runId} (epoch ${epoch} is stale)`);
  }
}

/** Workflow code made a different call than the journal recorded at this step id. Fatal. */
export class NonDeterminismError extends RatchetError {
  constructor(
    readonly stepId: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`non-determinism at step ${stepId}: journal has ${expected}, code called ${actual}`);
  }
}

/** A replay test reached a step that has no recorded result. */
export class ReplayDivergenceError extends RatchetError {
  constructor(
    readonly stepId: string,
    detail: string,
  ) {
    super(`replay diverged at step ${stepId}: ${detail}`);
  }
}

/** Thrown into workflow code when a ctx.step / ctx.llm / ctx.tool failed permanently. */
export class StepFailedError extends RatchetError {
  constructor(
    readonly stepId: string,
    readonly stepName: string,
    readonly cause_: SerializedError,
  ) {
    super(`step ${stepName} (${stepId}) failed: ${cause_.name}: ${cause_.message}`);
  }
}

/** Thrown into workflow code when a child run ends failed or cancelled. */
export class ChildFailedError extends RatchetError {
  constructor(
    readonly childRunId: string,
    readonly status: string,
    readonly childError?: SerializedError,
  ) {
    super(`child run ${childRunId} ended ${status}${childError ? `: ${childError.message}` : ''}`);
  }
}

/** A tool guard (policy) denied a tool call. */
export class ToolDeniedError extends RatchetError {
  constructor(
    readonly tool: string,
    readonly reason: string,
  ) {
    super(`tool ${tool} denied: ${reason}`);
  }
}

/** Tool arguments failed schema validation. Returned to the caller as data, not a crash. */
export class ToolArgsError extends RatchetError {
  constructor(
    readonly tool: string,
    readonly issues: string,
  ) {
    super(`invalid arguments for tool ${tool}: ${issues}`);
  }
}

export type LlmErrorKind = 'rate_limit' | 'server' | 'timeout' | 'invalid_request' | 'auth';

/** Providers throw this. rate_limit / server / timeout are retried inside the step. */
export class LlmProviderError extends RatchetError {
  constructor(
    readonly kind: LlmErrorKind,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
  get retryable(): boolean {
    return this.kind === 'rate_limit' || this.kind === 'server' || this.kind === 'timeout';
  }
}

export function serializeError(err: unknown): SerializedError {
  if (err instanceof StepFailedError) return { name: err.name, message: err.message, data: err.cause_ };
  if (err instanceof Error) return { name: err.name, message: err.message };
  return { name: 'Error', message: String(err) };
}
