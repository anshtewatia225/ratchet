// Synthetic workload generator. A spec is a seeded random program of ctx operations; the
// `chaos` workflow interprets it. Same seed => same program => same result, which is what lets
// us compare a chaos run against a fault-free oracle run.
import { prng } from '@ratchet/core';

export type Op =
  | { t: 'step'; v: number }
  | { t: 'llm'; v: number }
  | { t: 'tool'; sem: 'idempotent' | 'at-most-once'; v: number }
  | { t: 'sleep'; ms: number }
  | { t: 'approval' }
  | { t: 'fail'; v: number }
  | { t: 'child'; ops: Op[] }
  | { t: 'parallel'; branches: Op[][] };

export interface SpecOptions {
  maxDepth?: number;
  minOps?: number;
  maxOps?: number;
  /** Sleeps longer than the executor's inline threshold suspend the run. */
  longSleepMs?: number;
}

export function generateSpec(seed: number, opts: SpecOptions = {}): Op[] {
  const rand = prng(seed);
  const maxDepth = opts.maxDepth ?? 2;
  const minOps = opts.minOps ?? 4;
  const maxOps = opts.maxOps ?? 10;
  const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

  const gen = (depth: number, n: number): Op[] => {
    const ops: Op[] = [];
    for (let i = 0; i < n; i++) {
      const r = rand();
      const v = int(0, 1_000_000);
      if (r < 0.25) ops.push({ t: 'step', v });
      else if (r < 0.45) ops.push({ t: 'llm', v });
      else if (r < 0.6) ops.push({ t: 'tool', sem: rand() < 0.7 ? 'idempotent' : 'at-most-once', v });
      else if (r < 0.68) ops.push({ t: 'sleep', ms: rand() < 0.7 ? int(5, 40) : (opts.longSleepMs ?? 2500) });
      else if (r < 0.74) ops.push({ t: 'approval' });
      else if (r < 0.79) ops.push({ t: 'fail', v });
      else if (r < 0.9 && depth < maxDepth) ops.push({ t: 'child', ops: gen(depth + 1, int(2, 5)) });
      else if (depth < maxDepth) {
        ops.push({ t: 'parallel', branches: Array.from({ length: int(2, 3) }, () => gen(depth + 1, int(1, 3))) });
      } else ops.push({ t: 'step', v });
    }
    return ops;
  };
  return gen(0, int(minOps, maxOps));
}

export function countOps(ops: Op[]): Record<string, number> {
  const c: Record<string, number> = {};
  const walk = (list: Op[]) => {
    for (const o of list) {
      c[o.t] = (c[o.t] ?? 0) + 1;
      if (o.t === 'child') walk(o.ops);
      if (o.t === 'parallel') o.branches.forEach(walk);
    }
  };
  walk(ops);
  return c;
}
