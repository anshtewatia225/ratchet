import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ChildFailedError,
  RunExecution,
  StepFailedError,
  defineTool,
  defineWorkflow,
  forkRun,
  replayRecordedRun,
  type StoredEvent,
} from '../src/index.ts';
import { Crash, EchoLlm, drain, setup, startRun } from './helpers.ts';

describe('executor: basics', () => {
  it('runs steps and records a contiguous journal', async () => {
    const { deps, registry, store } = setup();
    registry.register(
      defineWorkflow('w', 1, async (ctx, input: { n: number }) => {
        const a = await ctx.step('double', async () => input.n * 2);
        const b = await ctx.step('inc', async () => a + 1);
        return { b };
      }),
    );
    await startRun(deps, 'r1', 'w', { n: 20 });
    const [o] = await drain(deps);
    expect(o!.status).toBe('completed');
    const run = (await store.getRun('r1'))!;
    expect(run.result).toEqual({ b: 41 });
    const events = await store.loadEvents('r1');
    expect(events.map((e) => e.type)).toEqual([
      'RunStarted',
      'StepStarted',
      'StepCompleted',
      'StepStarted',
      'StepCompleted',
      'RunCompleted',
    ]);
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('a crash mid-run resumes without re-running completed steps', async () => {
    const { deps, registry, store, advance } = setup();
    const calls: Record<string, number> = {};
    const count = (k: string) => (calls[k] = (calls[k] ?? 0) + 1);
    registry.register(
      defineWorkflow('w', 1, async (ctx) => {
        const a = await ctx.step('a', async () => (count('a'), 1));
        const b = await ctx.step('b', async () => (count('b'), 2));
        const c = await ctx.step('c', async () => (count('c'), 3));
        return a + b + c;
      }),
    );
    await startRun(deps, 'r1', 'w');
    let appends = 0;
    // Crash on the 7th write: c ran but its StepCompleted never committed.
    const crashing = {
      ...deps,
      hooks: {
        beforeAppend: () => {
          if (++appends === 7) throw new Crash('kill -9');
        },
      },
    };
    const claim = (await store.claimRun('w1', 1000))!;
    const first = await new RunExecution(crashing, claim).start();
    expect(first.status).toBe('abandoned');
    expect(await store.claimRun('w2', 1000)).toBeNull(); // lease still held
    advance(1500); // lease expires
    const [second] = await drain(deps);
    expect(second!.status).toBe('completed');
    expect((await store.getRun('r1'))!.result).toBe(6);
    expect(calls).toEqual({ a: 1, b: 1, c: 2 }); // c was executing at the crash: at-least-once
  });

  it('records ctx.now/random/uuid so they replay identically', async () => {
    const { deps, registry, store } = setup();
    const seen: unknown[] = [];
    registry.register(
      defineWorkflow('w', 1, async (ctx) => {
        const v = { u: ctx.uuid(), r: ctx.random(), t: ctx.now().toISOString() };
        seen.push(v);
        await ctx.waitForApproval('gate', {});
        return v;
      }),
    );
    await startRun(deps, 'r1', 'w');
    await drain(deps);
    await store.resolveSignal('r1', '4', { decision: 'approve' });
    await drain(deps);
    expect(seen.length).toBe(2);
    expect(seen[0]).toEqual(seen[1]);
    expect((await store.getRun('r1'))!.result).toEqual(seen[0]);
  });

  it('a failed step throws the same error live and on replay', async () => {
    const { deps, registry, store } = setup();
    const caught: string[] = [];
    registry.register(
      defineWorkflow('w', 1, async (ctx) => {
        try {
          await ctx.step('boom', async () => {
            throw new Error('nope');
          }, { retries: 2 });
        } catch (e) {
          caught.push(`${(e as Error).constructor.name}:${(e as StepFailedError).cause_.message}`);
        }
        await ctx.waitForApproval('gate', {});
        return 'ok';
      }),
    );
    await startRun(deps, 'r1', 'w');
    await drain(deps);
    await store.resolveSignal('r1', '2', { decision: 'approve' });
    await drain(deps);
    expect(caught).toEqual(['StepFailedError:nope', 'StepFailedError:nope']);
    const failed = (await store.loadEvents('r1')).find((e) => e.type === 'StepFailed')!;
    expect((failed.payload as { attempts: number }).attempts).toBe(3);
  });

  it('a workflow error fails the run with the serialized error', async () => {
    const { deps, registry, store } = setup();
    registry.register(
      defineWorkflow('w', 1, async () => {
        throw new TypeError('bad input');
      }),
    );
    await startRun(deps, 'r1', 'w');
    await drain(deps);
    const run = (await store.getRun('r1'))!;
    expect(run.status).toBe('failed');
    expect(run.error).toMatchObject({ name: 'TypeError', message: 'bad input' });
  });
});

describe('executor: determinism', () => {
  it('detects code that calls a different step than the journal recorded', async () => {
    const { deps, registry, store } = setup();
    registry.register(
      defineWorkflow('w', 1, async (ctx) => {
        await ctx.step('fetch', async () => 1);
        await ctx.waitForApproval('gate', {});
        return 'done';
      }),
    );
    await startRun(deps, 'r1', 'w');
    await drain(deps);
    // "Deploy" changed code under the same version while the run is suspended.
    registry.register(
      defineWorkflow('w', 1, async (ctx) => {
        await ctx.step('fetch-v2', async () => 1);
        await ctx.waitForApproval('gate', {});
        return 'done';
      }),
    );
    await store.resolveSignal('r1', '2', { decision: 'approve' });
    await drain(deps);
    const run = (await store.getRun('r1'))!;
    expect(run.status).toBe('failed');
    expect(run.error?.name).toBe('NonDeterminismError');
  });

  it('user try/catch cannot swallow a suspension', async () => {
    const { deps, registry, store } = setup();
    registry.register(
      defineWorkflow('w', 1, async (ctx) => {
        try {
          return await ctx.waitForApproval('gate', {});
        } catch {
          return 'swallowed';
        }
      }),
    );
    await startRun(deps, 'r1', 'w');
    const [o] = await drain(deps);
    expect(o!.status).toBe('suspended');
    expect((await store.getRun('r1'))!.status).toBe('suspended');
  });
});

describe('executor: llm', () => {
  it('retries transient provider errors inside one step and records cost', async () => {
    const llm = new EchoLlm();
    llm.failuresBeforeSuccess = 2;
    const { deps, registry, store } = setup({
      providers: { echo: llm },
      pricing: (_p, _m, u) => u.inputTokens * 0.001 + u.outputTokens * 0.002,
    });
    registry.register(
      defineWorkflow('w', 1, async (ctx) => {
        const r = await ctx.llm('ask', { model: 'm1', messages: [{ role: 'user', content: 'hi' }] });
        return r.text;
      }),
    );
    await startRun(deps, 'r1', 'w');
    await drain(deps);
    const run = (await store.getRun('r1'))!;
    expect(run.result).toBe('echo: hi');
    expect(run.costUsd).toBeCloseTo(0.02);
    expect(run.llmCalls).toBe(1);
    const ev = (await store.loadEvents('r1')).find((e) => e.type === 'LlmCompleted')!;
    expect(ev.payload).toMatchObject({ attempts: 3, attemptErrors: [expect.stringContaining('rate_limit'), expect.anything()] });
    expect(llm.calls).toBe(3);
  });

  it('never re-calls the LLM for a completed step after a crash', async () => {
    const llm = new EchoLlm();
    const { deps, registry, store, advance } = setup({ providers: { echo: llm } });
    registry.register(
      defineWorkflow('w', 1, async (ctx) => {
        const out: string[] = [];
        for (let i = 0; i < 4; i++) {
          out.push((await ctx.llm(`turn${i}`, { model: 'm', messages: [{ role: 'user', content: `${i}` }] })).text);
        }
        return out;
      }),
    );
    await startRun(deps, 'r1', 'w');
    let n = 0;
    const crashAfterThird = {
      ...deps,
      hooks: {
        afterAppend: (i: { events: StoredEvent[] }) => {
          if (i.events.some((e) => e.type === 'LlmCompleted') && ++n === 3) throw new Crash();
        },
      },
    };
    await new RunExecution(crashAfterThird, (await store.claimRun('w1', 1000))!).start();
    expect(llm.calls).toBe(3);
    advance(2000);
    await drain(deps);
    expect(llm.calls).toBe(4); // only the 4th turn was new
    expect((await store.getRun('r1'))!.status).toBe('completed');
  });
});

describe('executor: tools', () => {
  const effects: string[] = [];
  const send = defineTool({
    name: 'send_email',
    description: 'sends an email',
    schema: z.object({ to: z.string() }),
    semantics: 'at-most-once',
    run: async (args, ctx) => {
      effects.push(`${args.to}:${ctx.idempotencyKey}`);
      return { sent: true };
    },
  });

  it('validates arguments with the schema', async () => {
    const { deps, registry, store } = setup();
    registry.register(
      defineWorkflow('w', 1, async (ctx) => {
        try {
          await ctx.tool(send, { to: 42 } as unknown as { to: string });
        } catch (e) {
          return (e as Error).name;
        }
      }),
    );
    await startRun(deps, 'r1', 'w');
    await drain(deps);
    expect((await store.getRun('r1'))!.result).toBe('ToolArgsError');
  });

  it('at-most-once: a crash inside the tool produces an outcome_unknown approval, never a retry', async () => {
    effects.length = 0;
    const { deps, registry, store, advance } = setup();
    registry.register(
      defineWorkflow('w', 1, async (ctx) => ctx.tool(send, { to: 'a@x.com' })),
    );
    await startRun(deps, 'r1', 'w');
    const crashBeforeResult = {
      ...deps,
      hooks: {
        beforeAppend: (i: { events: { type: string }[] }) => {
          if (i.events.some((e) => e.type === 'ToolCompleted')) throw new Crash();
        },
      },
    };
    await new RunExecution(crashBeforeResult, (await store.claimRun('w1', 1000))!).start();
    expect(effects.length).toBe(1);
    advance(2000);
    const [o] = await drain(deps);
    expect(o!.status).toBe('suspended');
    expect(effects.length).toBe(1); // not retried
    const [sig] = await store.listSignals({ status: 'pending' });
    expect(sig!.kind).toBe('outcome_unknown');
    // A human checks the mail server and confirms it was sent.
    await store.resolveSignal('r1', sig!.key, { decision: 'mark_done', result: { sent: true }, by: 'ops' });
    await drain(deps);
    const run = (await store.getRun('r1'))!;
    expect(run.status).toBe('completed');
    expect(run.result).toEqual({ sent: true });
    expect(effects.length).toBe(1);
  });

  it('idempotent: a crash inside the tool re-executes it with the same idempotency key', async () => {
    const keys: string[] = [];
    const put = defineTool({
      name: 'put',
      description: 'idempotent write',
      schema: z.object({ v: z.number() }),
      semantics: 'idempotent',
      run: async (_a, ctx) => {
        keys.push(ctx.idempotencyKey);
        return 'ok';
      },
    });
    const { deps, registry, store, advance } = setup();
    registry.register(defineWorkflow('w', 1, async (ctx) => ctx.tool(put, { v: 1 })));
    await startRun(deps, 'r1', 'w');
    const crash = {
      ...deps,
      hooks: {
        beforeAppend: (i: { events: { type: string }[] }) => {
          if (i.events.some((e) => e.type === 'ToolCompleted')) throw new Crash();
        },
      },
    };
    await new RunExecution(crash, (await store.claimRun('w1', 1000))!).start();
    advance(2000);
    await drain(deps);
    expect(keys).toEqual(['r1:1', 'r1:1']);
    expect((await store.getRun('r1'))!.status).toBe('completed');
  });

  it('guards can deny or require approval; middleware wraps execution', async () => {
    const log: string[] = [];
    const { deps, registry, store } = setup({
      toolGuards: [
        (call) =>
          (call.args as { to: string }).to.endsWith('@evil.com')
            ? { action: 'deny', reason: 'blocked domain' }
            : (call.args as { to: string }).to.startsWith('ceo')
              ? { action: 'require_approval', reason: 'emails to the CEO need approval' }
              : { action: 'allow' },
      ],
      toolMiddleware: [
        async (call, next) => {
          log.push(`before:${call.tool.name}`);
          const r = await next();
          log.push('after');
          return r;
        },
      ],
    });
    registry.register(
      defineWorkflow('w', 1, async (ctx) => {
        const out: string[] = [];
        for (const to of ['a@x.com', 'b@evil.com', 'ceo@x.com']) {
          try {
            await ctx.tool(send, { to });
            out.push(`${to}:sent`);
          } catch (e) {
            out.push(`${to}:${(e as StepFailedError).cause_?.name}`);
          }
        }
        return out;
      }),
    );
    await startRun(deps, 'r1', 'w');
    await drain(deps);
    const [sig] = await store.listSignals({ status: 'pending' });
    expect(sig!.kind).toBe('policy');
    await store.resolveSignal('r1', sig!.key, { decision: 'approve', by: 'alice' });
    await drain(deps);
    const run = (await store.getRun('r1'))!;
    expect(run.result).toEqual(['a@x.com:sent', 'b@evil.com:ToolDeniedError', 'ceo@x.com:sent']);
    expect(log).toEqual(['before:send_email', 'after', 'before:send_email', 'after']);
    const decisions = (await store.loadEvents('r1')).filter((e) => e.type === 'PolicyDecision');
    expect(decisions.length).toBe(2);
  });
});

describe('executor: waits', () => {
  it('short sleeps run inline; long sleeps suspend until wake_at', async () => {
    const { deps, registry, store, advance } = setup();
    registry.register(
      defineWorkflow('w', 1, async (ctx) => {
        await ctx.sleep('short', 10);
        await ctx.sleep('long', 60_000);
        return 'awake';
      }),
    );
    await startRun(deps, 'r1', 'w');
    const [o] = await drain(deps);
    expect(o!.status).toBe('suspended');
    expect((await store.getRun('r1'))!.wakeAt).not.toBeNull();
    expect(await drain(deps)).toEqual([]);
    advance(61_000);
    await drain(deps);
    expect((await store.getRun('r1'))!.result).toBe('awake');
  });

  it('approval timeout resolves as timeout', async () => {
    const { deps, registry, store, advance } = setup();
    registry.register(
      defineWorkflow('w', 1, async (ctx) => (await ctx.waitForApproval('ok?', { x: 1 }, { timeoutMs: 5000 })).decision),
    );
    await startRun(deps, 'r1', 'w');
    await drain(deps);
    advance(6000);
    await drain(deps);
    expect((await store.getRun('r1'))!.result).toBe('timeout');
  });

  it('children: parent waits, wakes on completion, and sees failures as ChildFailedError', async () => {
    const { deps, registry, store } = setup();
    registry.register(
      defineWorkflow('kid', 1, async (ctx, input: { n: number }) => {
        if (input.n < 0) throw new Error('negative');
        return ctx.step('sq', async () => input.n * input.n);
      }),
      defineWorkflow('parent', 1, async (ctx) => {
        const a = await ctx.child<number>('a', 'kid', { n: 3 });
        let err = '';
        try {
          await ctx.child('b', 'kid', { n: -1 });
        } catch (e) {
          err = e instanceof ChildFailedError ? e.status : 'other';
        }
        return { a, err };
      }),
    );
    await startRun(deps, 'p', 'parent');
    await drain(deps);
    const p = (await store.getRun('p'))!;
    expect(p.result).toEqual({ a: 9, err: 'failed' });
    const kids = await store.listRuns({ parentRunId: 'p' });
    expect(kids.map((k) => k.id).sort()).toEqual(['p:1', 'p:2']);
    expect(kids.every((k) => k.rootRunId === 'p')).toBe(true);
  });

  it('parallel branches get deterministic scoped ids and all spawn before suspending', async () => {
    const { deps, registry, store } = setup();
    registry.register(
      defineWorkflow('kid', 1, async (_ctx, input: string) => input.toUpperCase()),
      defineWorkflow('fan', 1, async (ctx) => {
        const r = await ctx.parallel(
          ['a', 'b', 'c'].map((t) => async (c) => {
            const pre = await c.step('prep', async () => t);
            return c.child<string>(`kid-${t}`, 'kid', pre);
          }),
        );
        return r;
      }),
    );
    await startRun(deps, 'f', 'fan');
    const first = await new RunExecution(deps, (await store.claimRun('w1', 1000))!).start();
    expect(first.status).toBe('suspended');
    const spawned = (await store.loadEvents('f')).filter((e) => e.type === 'ChildSpawned');
    expect(spawned.map((e) => e.stepId)).toEqual(['1/0:2', '1/1:2', '1/2:2']);
    await drain(deps);
    expect((await store.getRun('f'))!.result).toEqual(['A', 'B', 'C']);
  });

  it('a wake during execution is not lost (re-queued instead of suspended)', async () => {
    const { deps, registry, store } = setup();
    registry.register(defineWorkflow('w', 1, async (ctx) => ctx.waitForApproval('gate', {})));
    await startRun(deps, 'r1', 'w');
    const racing = {
      ...deps,
      hooks: {
        beforeAppend: async (i: { events: { type: string }[] }) => {
          if (i.events[0]?.type === 'RunSuspended') await store.wakeRun('r1');
        },
      },
    };
    const o = await new RunExecution(racing, (await store.claimRun('w1', 1000))!).start();
    expect(o.status).toBe('requeued');
    expect((await store.getRun('r1'))!.status).toBe('queued');
  });

  it('cancel propagates to children', async () => {
    const { deps, registry, store } = setup();
    registry.register(
      defineWorkflow('kid', 1, async (ctx) => ctx.waitForApproval('never', {})),
      defineWorkflow('p', 1, async (ctx) => ctx.parallel([0, 1].map((i) => (c) => c.child(`k${i}`, 'kid', i)))),
    );
    await startRun(deps, 'p', 'p');
    await drain(deps);
    expect((await store.listRuns({ parentRunId: 'p' })).every((k) => k.status === 'suspended')).toBe(true);
    await store.requestCancel('p');
    await drain(deps);
    const all = await store.listRuns({ rootRunId: 'p' });
    expect(all.map((r) => r.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  });
});

describe('executor: fencing', () => {
  it('a zombie execution cannot write after another worker took over', async () => {
    const { deps, registry, store, advance } = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let zombieCalls = 0;
    registry.register(
      defineWorkflow('w', 1, async (ctx) => {
        await ctx.step('slow', async () => {
          zombieCalls++;
          if (zombieCalls === 1) await gate; // first execution "freezes" here
          return 'x';
        });
        return 'done';
      }),
    );
    await startRun(deps, 'r1', 'w');
    const zombie = new RunExecution(deps, (await store.claimRun('w1', 1000))!);
    const zombieOutcome = zombie.start();
    await new Promise((r) => setTimeout(r, 20));
    advance(2000); // lease expires while frozen
    const [takeover] = await drain(deps);
    expect(takeover!.status).toBe('completed');
    release(); // zombie wakes up and tries to record its result
    const z = await zombieOutcome;
    expect(z.status).toBe('abandoned');
    expect(store.rejectedAppends).toBeGreaterThan(0);
    const events = await store.loadEvents('r1');
    expect(events.filter((e) => e.type === 'StepCompleted').length).toBe(1);
    expect(events.filter((e) => e.type === 'RunCompleted').length).toBe(1);
  });
});

describe('fork and replay', () => {
  it('fork reuses completed steps and applies LLM overrides from the fork point', async () => {
    const llm = new EchoLlm();
    const { deps, registry, store } = setup({ providers: { echo: llm } });
    registry.register(
      defineWorkflow('w', 1, async (ctx) => {
        const a = await ctx.llm('draft', { model: 'm', messages: [{ role: 'user', content: 'one' }] });
        const b = await ctx.llm('polish', { model: 'm', system: 'be terse', messages: [{ role: 'user', content: a.text }] });
        return b.text;
      }),
    );
    await startRun(deps, 'r1', 'w');
    await drain(deps);
    expect(llm.calls).toBe(2);
    const polishStep = (await store.loadEvents('r1')).find((e) => e.stepName === 'polish')!.stepId!;
    const fork = await forkRun(store, 'r1', polishStep, { overrides: { llm: { polish: { system: 'be verbose' } } } });
    await drain(deps);
    expect(llm.calls).toBe(3); // only the forked step ran
    const forked = (await store.getRun(fork.id))!;
    expect(forked.forkedFromRunId).toBe('r1');
    expect(forked.result).toBe('[be verbose] echo: echo: one');
  });

  it('replays a recorded run against current code, and catches an incompatible change', async () => {
    const llm = new EchoLlm();
    const { deps, registry, store } = setup({ providers: { echo: llm } });
    const v1 = defineWorkflow('w', 1, async (ctx) => {
      const a = await ctx.llm('ask', { model: 'm', messages: [{ role: 'user', content: 'q' }] });
      return ctx.step('shape', async () => a.text.length);
    });
    registry.register(v1);
    await startRun(deps, 'r1', 'w');
    await drain(deps);
    const run = (await store.getRun('r1'))!;
    const recording = { run, events: await store.loadEvents('r1') };
    const callsBefore = llm.calls;

    const ok = await replayRecordedRun(registry, recording);
    expect(ok.detail).toBeUndefined();
    expect(ok).toMatchObject({ ok: true, outcome: 'completed' });
    expect(llm.calls).toBe(callsBefore); // no network during replay

    const { Registry, defineWorkflow: dw } = await import('../src/index.ts');
    const changed = new Registry().register(
      dw('w', 1, async (ctx) => {
        const a = await ctx.llm('ask-v2', { model: 'm', messages: [{ role: 'user', content: 'q' }] });
        return a.text.length;
      }),
    );
    const bad = await replayRecordedRun(changed, recording);
    expect(bad.ok).toBe(false);
    expect(bad.detail).toMatch(/non-determinism at step 1/);
  });
});
