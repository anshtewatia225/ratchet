import type { WorkflowContext } from './context.ts';

// `any` defaults are deliberate: the registry stores workflows with different input types, and with
// `unknown` the (contravariant) input parameter would make specific workflows unassignable.
/* eslint-disable @typescript-eslint/no-explicit-any */
export type WorkflowFn<I = any, O = any> = (ctx: WorkflowContext, input: I) => Promise<O>;

export interface WorkflowDefinition<I = any, O = any> {
  name: string;
  /** Bump when a change would alter the sequence of ctx calls for in-flight runs. */
  version: number;
  fn: WorkflowFn<I, O>;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export function defineWorkflow<I, O>(
  name: string,
  version: number,
  fn: WorkflowFn<I, O>,
): WorkflowDefinition<I, O> {
  return { name, version, fn };
}

/** Workflows a worker can execute, keyed by name and version. */
export class Registry {
  private readonly byKey = new Map<string, WorkflowDefinition>();
  private readonly latest = new Map<string, number>();

  register(...defs: WorkflowDefinition[]): this {
    for (const d of defs) {
      this.byKey.set(`${d.name}@${d.version}`, d);
      this.latest.set(d.name, Math.max(this.latest.get(d.name) ?? 0, d.version));
    }
    return this;
  }

  get(name: string, version: number): WorkflowDefinition | undefined {
    return this.byKey.get(`${name}@${version}`);
  }

  latestVersion(name: string): number | undefined {
    return this.latest.get(name);
  }

  list(): { name: string; versions: number[] }[] {
    const out = new Map<string, number[]>();
    for (const d of this.byKey.values()) out.set(d.name, [...(out.get(d.name) ?? []), d.version]);
    return [...out].map(([name, versions]) => ({ name, versions: versions.sort((a, b) => a - b) }));
  }
}
