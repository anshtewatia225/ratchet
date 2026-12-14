// The `chaos` workflow, its tools, and the "external world" they act on. The external world is a
// separate backend (a Postgres table in real chaos runs, a Map in the oracle) so invariants can
// check what actually happened outside the runtime: how many times each effect was applied.
import { z } from 'zod';
import pg from 'pg';
import {
  defineTool,
  defineWorkflow,
  fnv1a,
  type LlmCallContext,
  type WorkflowContext,
  type WorkflowDefinition,
} from '@ratchet/core';
import type { MockCall, Scenario } from '@ratchet/llm';
import type { Op } from './spec.ts';

export interface EffectsBackend {
  /** Records one execution of a side effect keyed by idempotency key. */
  apply(key: string, sem: 'idempotent' | 'at-most-once', runId: string, stepId: string): Promise<void>;
  /** Whether the effect with this key took place (used to resolve outcome_unknown). */
  applied(key: string): Promise<boolean>;
  /** Records one LLM call (first attempt only; retries within a step are not repeats). */
  llmCall(runId: string, stepId: string, inputTokens: number): Promise<void>;
}

export class MemoryEffects implements EffectsBackend {
  readonly effects = new Map<string, { sem: string; attempts: number }>();
  readonly llmCalls = new Map<string, number>();
  async apply(key: string, sem: 'idempotent' | 'at-most-once') {
    const e = this.effects.get(key);
    if (e) e.attempts++;
    else this.effects.set(key, { sem, attempts: 1 });
  }
  async applied(key: string) {
    return this.effects.has(key);
  }
  async llmCall(runId: string, stepId: string) {
    const k = `${runId}|${stepId}`;
    this.llmCalls.set(k, (this.llmCalls.get(k) ?? 0) + 1);
  }
}

export const CHAOS_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS chaos_effects (
  key text PRIMARY KEY, sem text NOT NULL, run_id text NOT NULL, step_id text NOT NULL,
  attempts integer NOT NULL DEFAULT 1, first_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS chaos_llm_calls (
  run_id text NOT NULL, step_id text NOT NULL, calls integer NOT NULL DEFAULT 1,
  input_tokens bigint NOT NULL DEFAULT 0, PRIMARY KEY (run_id, step_id));
`;

export class PgEffects implements EffectsBackend {
  constructor(private readonly pool: pg.Pool) {}
  async apply(key: string, sem: string, runId: string, stepId: string) {
    await this.pool.query(
      `INSERT INTO chaos_effects (key, sem, run_id, step_id) VALUES ($1, $2, $3, $4)
       ON CONFLICT (key) DO UPDATE SET attempts = chaos_effects.attempts + 1`,
      [key, sem, runId, stepId],
    );
  }
  async applied(key: string) {
    return (await this.pool.query('SELECT 1 FROM chaos_effects WHERE key = $1', [key])).rowCount! > 0;
  }
  async llmCall(runId: string, stepId: string, inputTokens: number) {
    await this.pool.query(
      `INSERT INTO chaos_llm_calls (run_id, step_id, input_tokens) VALUES ($1, $2, $3)
       ON CONFLICT (run_id, step_id) DO UPDATE SET calls = chaos_llm_calls.calls + 1,
         input_tokens = chaos_llm_calls.input_tokens + EXCLUDED.input_tokens`,
      [runId, stepId, inputTokens],
    );
  }
}

const h = (s: string) => fnv1a(s);

/** Deterministic tool result: a function of the arguments only. */
export const toolResult = (v: string) => h(`tool:${v}`);

/** Deterministic approval decision, shared by the harness approver and the oracle. */
export function approvalDecision(runId: string, key: string): 'approve' | 'reject' {
  return parseInt(h(`${runId}|${key}`), 16) % 4 === 0 ? 'reject' : 'approve';
}

export function createChaosRuntime(effects: EffectsBackend) {
  const toolFor = (sem: 'idempotent' | 'at-most-once') =>
    defineTool({
      name: sem === 'idempotent' ? 'chaos_put' : 'chaos_send',
      description: `synthetic ${sem} side effect`,
      schema: z.object({ v: z.string() }),
      semantics: sem,
      run: async ({ v }, ctx) => {
        await effects.apply(ctx.idempotencyKey, sem, ctx.runId, ctx.stepId);
        return toolResult(v);
      },
    });
  const put = toolFor('idempotent');
  const send = toolFor('at-most-once');

  const interp = async (ctx: WorkflowContext, ops: Op[], seed: string): Promise<string> => {
    let acc = seed;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!;
      switch (op.t) {
        case 'step': {
          const r = await ctx.step(`s${i}`, async () => h(`${acc}:${op.v}`));
          acc = h(acc + r);
          break;
        }
        case 'llm': {
          const r = await ctx.llm(`l${i}`, {
            model: 'mock-small',
            messages: [{ role: 'user', content: `${acc}:${op.v}` }],
            metadata: { scenario: 'chaos' },
          });
          acc = h(acc + r.text);
          break;
        }
        case 'tool': {
          const r = await ctx.tool(op.sem === 'idempotent' ? put : send, { v: h(`${acc}:${op.v}`) });
          acc = h(acc + r);
          break;
        }
        case 'sleep':
          await ctx.sleep(`z${i}`, op.ms);
          acc = h(`${acc}z`);
          break;
        case 'approval': {
          const a = await ctx.waitForApproval(`a${i}`, { acc });
          acc = h(acc + a.decision);
          break;
        }
        case 'fail':
          try {
            await ctx.step(`f${i}`, async () => {
              throw new Error(`planned failure ${op.v}`);
            });
          } catch {
            acc = h(`${acc}E`);
          }
          break;
        case 'child': {
          const r = await ctx.child<{ digest: string }>(`c${i}`, 'chaos', { ops: op.ops, seed: acc });
          acc = h(acc + r.digest);
          break;
        }
        case 'parallel': {
          const rs = await ctx.parallel(op.branches.map((b) => (c: WorkflowContext) => interp(c, b, acc)));
          acc = h(acc + rs.join(','));
          break;
        }
      }
    }
    return acc;
  };

  const workflow: WorkflowDefinition = defineWorkflow(
    'chaos',
    1,
    async (ctx, input: { ops: Op[]; seed: string }) => ({ digest: await interp(ctx, input.ops, input.seed) }),
  );

  const scenarios: Record<string, Scenario> = {
    chaos: (req) => ({ text: `llm:${h(String(req.messages[0]?.content))}` }),
  };

  const onLlmCall = async (call: MockCall) => {
    const ctx: LlmCallContext = call.ctx;
    if (ctx.attempt === 1) {
      const chars = call.req.messages.map((m) => m.content).join('').length;
      await effects.llmCall(ctx.runId, ctx.stepId, Math.ceil(chars / 4));
    }
  };

  return { workflows: [workflow], scenarios, onLlmCall };
}
