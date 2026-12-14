// pnpm bench [--quick]
// Reproducible benchmarks. Writes docs/results/benchmarks.{md,json}.
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import pg from 'pg';
import {
  MemoryStore,
  Registry,
  RunExecution,
  defineWorkflow,
  prng,
  type ExecutorDeps,
} from '@ratchet/core';
import { PgStore } from '@ratchet/store-pg';
import { MockProvider, pricing, scripted } from '@ratchet/llm';
import { researchScenarios, researchWorkflows } from '@ratchet/examples-research';
import type { Op } from '@ratchet/chaos';
import { REPO_ROOT, spawnWorker, type WorkerProcess } from '../../worker/src/spawn.ts';
import { startEmbeddedPg } from '../../../scripts/embedded-pg.ts';

const { values } = parseArgs({ options: { quick: { type: 'boolean', default: false } } });
const quick = values.quick;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
};
const median = (xs: number[]) => pct(xs, 50);
const r1 = (n: number) => Math.round(n * 10) / 10;

console.log('starting embedded postgres…');
const server = await startEmbeddedPg({ dir: '.data/pg-bench', port: 54337, database: 'postgres', fresh: true });
let dbn = 0;
async function freshDb(): Promise<string> {
  const name = `bench_${++dbn}`;
  const c = new pg.Client({ connectionString: server.url });
  await c.connect();
  await c.query(`CREATE DATABASE ${name}`);
  await c.end();
  const u = new URL(server.url);
  u.pathname = `/${name}`;
  return u.toString();
}
async function pgVersion(): Promise<string> {
  const c = new pg.Client({ connectionString: server.url });
  await c.connect();
  const v = (await c.query<{ v: string }>(`SELECT current_setting('server_version') AS v`)).rows[0]!.v;
  await c.end();
  return v;
}
const PG_VERSION = await pgVersion();
const results: Record<string, unknown> = {};

// ---------------------------------------------------------------------------------------------
// 1. Per-step journal overhead (single process, real Postgres, no-op steps).
console.log('1/5 per-step overhead…');
{
  const store = await PgStore.connect({ connectionString: await freshDb() });
  const N = quick ? 100 : 500;
  const stepMs: number[] = [];
  const appendMs: number[] = [];
  let tA = 0;
  const registry = new Registry().register(
    defineWorkflow('noop', 1, async (ctx) => {
      for (let i = 0; i < N; i++) {
        const t = performance.now();
        await ctx.step(`s${i}`, async () => i);
        stepMs.push(performance.now() - t);
      }
      return N;
    }),
  );
  const deps: ExecutorDeps = {
    store,
    registry,
    hooks: {
      beforeAppend: () => void (tA = performance.now()),
      afterAppend: () => void appendMs.push(performance.now() - tA),
    },
  };
  await store.createRun({ id: 'b', workflow: 'noop', workflowVersion: 1, input: null });
  const t0 = performance.now();
  await new RunExecution(deps, (await store.claimRun('bench', 60_000))!).start();
  const total = performance.now() - t0;
  results.overhead = {
    steps: N,
    stepP50Ms: r1(pct(stepMs, 50)),
    stepP99Ms: r1(pct(stepMs, 99)),
    appendP50Ms: r1(pct(appendMs, 50)),
    appendP99Ms: r1(pct(appendMs, 99)),
    stepsPerSecSingleRun: Math.round(N / (total / 1000)),
  };
  await store.close();
}

// ---------------------------------------------------------------------------------------------
// 2. Throughput vs number of worker processes (many runs, no-op steps, zero-latency mock LLM).
console.log('2/5 throughput vs workers…');
{
  const counts = quick ? [1, 2] : [1, 2, 4, 8];
  const RUNS = quick ? 60 : 200;
  const STEPS = 20;
  const ops: Op[] = Array.from({ length: STEPS }, (_, i) => (i % 4 === 3 ? { t: 'llm', v: i } : { t: 'step', v: i }) as Op);
  const rows: {
    workers: number;
    synchronousCommit: boolean;
    runs: number;
    steps: number;
    seconds: number;
    stepsPerSec: number;
    runsPerSec: number;
    commitsPerSec: number;
  }[] = [];
  // The last variant is a diagnostic, NOT a durable configuration: with synchronous_commit off,
  // Postgres acknowledges a commit before its WAL is flushed to disk. If throughput jumps there,
  // the ceiling in the normal rows is the per-commit disk flush, not the runtime.
  const variants = [...counts.map((k) => ({ k, sync: true })), { k: counts[counts.length - 1]!, sync: false }];
  for (const { k, sync } of variants) {
    const url = await freshDb();
    if (!sync) {
      const c = new pg.Client({ connectionString: server.url });
      await c.connect();
      await c.query(`ALTER DATABASE ${new URL(url).pathname.slice(1)} SET synchronous_commit = off`);
      await c.end();
    }
    const store = await PgStore.connect({ connectionString: url });
    const commits = async () =>
      Number(
        (await store.pool.query<{ n: string }>(`SELECT xact_commit n FROM pg_stat_database WHERE datname = current_database()`))
          .rows[0]!.n,
      );
    const ws: WorkerProcess[] = [];
    for (let i = 0; i < k; i++) {
      ws.push(spawnWorker({ id: `b${i}`, databaseUrl: url, env: { LOG: 'json', WORKER_CONCURRENCY: 8, POLL_MS: 100, LEASE_MS: 15000 } }));
    }
    await Promise.all(ws.map((w) => w.waitFor(/worker started/))); // all booted before the clock starts
    const c0 = await commits();
    const t0 = performance.now();
    for (let i = 0; i < RUNS; i++) {
      await store.createRun({ id: `t${i}`, workflow: 'chaos', workflowVersion: 1, input: { ops, seed: `s${i}` } });
    }
    for (;;) {
      const { rows: r } = await store.pool.query<{ n: string }>(`SELECT count(*) n FROM runs WHERE status <> 'completed'`);
      if (Number(r[0]!.n) === 0) break;
      await sleep(100);
    }
    const seconds = (performance.now() - t0) / 1000;
    // Stats are reported with a small delay; give the collector a moment.
    await sleep(700);
    const commitsPerSec = ((await commits()) - c0) / seconds;
    rows.push({
      workers: k,
      synchronousCommit: sync,
      runs: RUNS,
      steps: RUNS * STEPS,
      seconds: r1(seconds),
      stepsPerSec: Math.round((RUNS * STEPS) / seconds),
      runsPerSec: r1(RUNS / seconds),
      commitsPerSec: Math.round(commitsPerSec),
    });
    ws.forEach((w) => w.kill());
    await Promise.all(ws.map((w) => w.exited));
    if (sync && k === counts[counts.length - 1]) {
      const size = await store.pool.query<{ events: string; bytes: string; avg_payload: string }>(
        `SELECT count(*) events, pg_total_relation_size('events') bytes, avg(octet_length(payload::text)) avg_payload FROM events`,
      );
      const s = size.rows[0]!;
      results.storage = {
        events: Number(s.events),
        totalBytesIncludingIndexes: Number(s.bytes),
        bytesPerEvent: Math.round(Number(s.bytes) / Number(s.events)),
        avgPayloadBytes: Math.round(Number(s.avg_payload)),
      };
    }
    await store.close();
  }
  results.throughput = rows;
}

// ---------------------------------------------------------------------------------------------
// 3. Recovery time after a crash vs lease TTL.
console.log('3/5 recovery time vs lease…');
{
  const ttls = quick ? [1000, 3000] : [1000, 2000, 5000, 10000];
  const trials = quick ? 1 : 3;
  const rows: { leaseMs: number; heartbeatMs: number; recoveryP50Ms: number; recoveryMaxMs: number; heartbeatWritesPerRunPerMin: number }[] = [];
  // Long enough (60 LLM calls × 50 ms) that the run is still mid-flight when it is killed.
  const ops: Op[] = Array.from({ length: 60 }, (_, i) => ({ t: 'llm', v: i }) as Op);
  for (const ttl of ttls) {
    const samples: number[] = [];
    const hb = Math.floor(ttl / 3);
    for (let t = 0; t < trials; t++) {
      const url = await freshDb();
      const store = await PgStore.connect({ connectionString: url });
      const base = { LOG: 'json', LEASE_MS: ttl, HEARTBEAT_MS: hb, POLL_MS: 100, MOCK_LATENCY_MS: '50-50' };
      // Both workers are fully booted before the run exists, so boot time never counts as recovery.
      const ws = { A: spawnWorker({ id: 'A', databaseUrl: url, env: base }), B: spawnWorker({ id: 'B', databaseUrl: url, env: base }) };
      await Promise.all([ws.A.waitFor(/worker started/), ws.B.waitFor(/worker started/)]);
      await store.createRun({ id: 'r', workflow: 'chaos', workflowVersion: 1, input: { ops, seed: 's' } });
      // Wait until the owner is mid-run, then hard-kill whichever worker holds the lease.
      let owner: 'A' | 'B' | undefined;
      for (let i = 0; i < 500 && !owner; i++) {
        const { rows: r } = await store.pool.query<{ owner: string | null; n: string }>(
          `SELECT lease_owner owner, (SELECT count(*) FROM events WHERE run_id = 'r') n FROM runs WHERE id = 'r'`,
        );
        if (r[0] && Number(r[0].n) >= 10 && (r[0].owner === 'A' || r[0].owner === 'B')) owner = r[0].owner;
        else await sleep(10);
      }
      if (!owner) throw new Error('recovery bench: run was never claimed');
      ws[owner].kill();
      const crashedAt = Date.now();
      await ws[owner].exited;
      let recoveredAt = 0;
      for (let i = 0; i < 2000 && !recoveredAt; i++) {
        const { rows: r } = await store.pool.query(`SELECT 1 FROM events WHERE run_id = 'r' AND lease_epoch = 2 LIMIT 1`);
        if (r.length) recoveredAt = Date.now();
        else await sleep(10);
      }
      if (!recoveredAt) throw new Error(`recovery bench: no takeover within 20s (lease ${ttl} ms)`);
      samples.push(recoveredAt - crashedAt);
      const survivor = owner === 'A' ? ws.B : ws.A;
      survivor.kill();
      await survivor.exited;
      await store.close();
    }
    rows.push({
      leaseMs: ttl,
      heartbeatMs: hb,
      recoveryP50Ms: median(samples),
      recoveryMaxMs: Math.max(...samples),
      heartbeatWritesPerRunPerMin: Math.round(60_000 / hb),
    });
  }
  results.recovery = rows;
}

// ---------------------------------------------------------------------------------------------
// 4. Wasted LLM work after a crash: durable resume vs naive restart-from-scratch.
console.log('4/5 wasted work vs naive restart…');
{
  const TURNS = 10;
  const trials = quick ? 30 : 200;
  const agent = defineWorkflow('agent', 1, async (ctx) => {
    const msgs: { role: 'user' | 'assistant'; content: string }[] = [{ role: 'user', content: 'task' }];
    for (let i = 0; i < TURNS; i++) {
      const r = await ctx.llm(`turn${i}`, { model: 'mock-large', messages: msgs, metadata: { scenario: 's' } });
      msgs.push({ role: 'assistant', content: r.text }, { role: 'user', content: `continue ${i}` });
    }
    return msgs.length;
  });
  let durableCalls = 0;
  let durableTokens = 0;
  let naiveCalls = 0;
  let naiveTokens = 0;
  let baselineTokens = 0;
  const rand = prng(20261215); // seeded: crash points are the same on every run of the benchmark
  for (let trial = 0; trial < trials; trial++) {
    let t = 0;
    const store = new MemoryStore(() => t);
    const calls: number[] = [];
    const mock = new MockProvider({ scenarios: { s: scripted([{ text: 'x'.repeat(400) }]) } });
    const counting = {
      name: 'mock',
      complete: async (...a: Parameters<MockProvider['complete']>) => {
        const r = await mock.complete(...a);
        calls.push(r.usage.inputTokens + r.usage.outputTokens);
        return r;
      },
    };
    const registry = new Registry().register(agent);
    const crashAt = 1 + Math.floor(rand() * (TURNS * 2 + 1)); // a random write
    let writes = 0;
    const crashing: ExecutorDeps = {
      store,
      registry,
      providers: { mock: counting },
      pricing,
      hooks: {
        beforeAppend: () => {
          if (++writes === crashAt) throw new Error('crash');
        },
      },
    };
    await store.createRun({ id: 'a', workflow: 'agent', workflowVersion: 1, input: null });
    await new RunExecution(crashing, (await store.claimRun('w', 1000))!).start();
    const beforeCrash = calls.length;
    const tokensBeforeCrash = calls.reduce((s, x) => s + x, 0);
    t += 5000;
    await new RunExecution({ store, registry, providers: { mock: counting }, pricing }, (await store.claimRun('w', 1000))!).start();
    const all = calls.reduce((s, x) => s + x, 0);
    const fullRunTokens = (await store.getRun('a'))!.inputTokens + (await store.getRun('a'))!.outputTokens;
    baselineTokens += fullRunTokens;
    // Durable: everything beyond one clean run is waste.
    durableCalls += calls.length - TURNS;
    durableTokens += all - fullRunTokens;
    // Naive restart: every call made before the crash is thrown away and redone.
    naiveCalls += beforeCrash;
    naiveTokens += tokensBeforeCrash;
  }
  results.wastedWork = {
    trials,
    llmCallsPerRun: TURNS,
    durableRepeatedCallsPerCrash: r1(durableCalls / trials),
    naiveRepeatedCallsPerCrash: r1(naiveCalls / trials),
    durableWastedTokenPct: r1((durableTokens / baselineTokens) * 100),
    naiveWastedTokenPct: r1((naiveTokens / baselineTokens) * 100),
  };
}

// ---------------------------------------------------------------------------------------------
// 5. Journal growth in an agent loop (the known quadratic: each LLM event stores its request).
console.log('5/5 journal growth in an agent loop…');
{
  const store = new MemoryStore();
  const registry = new Registry().register(...researchWorkflows);
  const deps = { store, registry, providers: { mock: new MockProvider({ scenarios: researchScenarios }) }, pricing };
  await store.createRun({ id: 'g', workflow: 'research', workflowVersion: 1, input: { question: 'growth', autoApprove: true } });
  for (;;) {
    const c = await store.claimRun('w', 30_000);
    if (!c) break;
    await new RunExecution(deps, c).start();
  }
  const sub = (await store.listRuns({ parentRunId: 'g' }))[0]!;
  const ev = (await store.loadEvents(sub.id)).filter((e) => e.type === 'LlmCompleted');
  results.agentLoopGrowth = ev.map((e, i) => ({ turn: i, llmEventBytes: JSON.stringify(e.payload).length }));
}

await server.stop();

// ---------------------------------------------------------------------------------------------
const env = {
  os: `${os.type()} ${os.release()}`,
  cpu: os.cpus()[0]?.model ?? 'unknown',
  cores: os.cpus().length,
  memoryGb: Math.round(os.totalmem() / 1e9),
  node: process.version,
  postgres: `${PG_VERSION} (embedded-postgres, local loopback)`,
  quick,
  date: new Date().toISOString().slice(0, 10),
};
const out = path.join(REPO_ROOT, 'docs', 'results');
mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, 'benchmarks.json'), JSON.stringify({ env, ...results }, null, 2) + '\n');

const o = results.overhead as Record<string, number>;
const tp = results.throughput as {
  workers: number;
  synchronousCommit: boolean;
  runs: number;
  steps: number;
  seconds: number;
  stepsPerSec: number;
  runsPerSec: number;
  commitsPerSec: number;
}[];
const rc = results.recovery as { leaseMs: number; heartbeatMs: number; recoveryP50Ms: number; recoveryMaxMs: number; heartbeatWritesPerRunPerMin: number }[];
const ww = results.wastedWork as Record<string, number>;
const st = results.storage as Record<string, number>;
const gr = results.agentLoopGrowth as { turn: number; llmEventBytes: number }[];
const md = `# Benchmarks

Generated by \`pnpm bench${quick ? ' --quick' : ''}\` on ${env.date}. Numbers are from one laptop and are meant to show
shape and trade-offs, not to compete with production systems.

**Machine:** ${env.os} · ${env.cpu} (${env.cores} cores) · ${env.memoryGb} GB · Node ${env.node} · Postgres: ${env.postgres}

## 1. What durability costs per step

A no-op \`ctx.step\` writes two events (StepStarted, StepCompleted), each a fenced transaction
(\`SELECT … FOR UPDATE\`, epoch check, insert, projection update).

| Metric | Value |
|---|---|
| Per-step latency p50 / p99 | ${o.stepP50Ms} ms / ${o.stepP99Ms} ms |
| Per-write (append) latency p50 / p99 | ${o.appendP50Ms} ms / ${o.appendP99Ms} ms |
| Steps/sec, one run, sequential | ${o.stepsPerSecSingleRun} |

For comparison, one real LLM call takes from a few hundred milliseconds to tens of seconds. At the p50
above, journaling adds about ${r1((o.stepP50Ms! / 300) * 100)}% to a 300 ms call and less to anything slower.

## 2. Throughput as worker processes are added

${tp[0]?.runs} runs × 20 steps (every 4th an LLM call on a zero-latency mock), concurrency 8 per worker.
Workers are fully booted before the clock starts. "Commits/sec" counts every committed Postgres
transaction in the database during the run (appends, claims, heartbeats, polling).

| Workers | synchronous_commit | Seconds | Steps/sec | Runs/sec | Commits/sec |
|---|---|---|---|---|---|
${tp.map((r) => `| ${r.workers} | ${r.synchronousCommit ? 'on' : '**off (diagnostic)**'} | ${r.seconds} | ${r.stepsPerSec} | ${r.runsPerSec} | ${r.commitsPerSec} |`).join('\n')}

Every step is its own fenced commit. The last row is a diagnostic, not a durable configuration: it
turns off the wait for the WAL flush to disk, to test whether the disk is the ceiling.

How to read it: everything here (every worker process, Postgres, and the benchmark itself) shares
one laptop CPU, so adding worker processes stops helping once they compete with Postgres for cores.
If the \`off\` row is not much faster than the \`on\` row with the same worker count, the disk flush is
not the main limit and CPU contention is. This has not been profiled. Each row is a single trial, so
expect noise of tens of percent between runs. Agent workloads sit far below this ceiling, because each
run spends almost all its time waiting on LLM calls. Batching several steps' events into one transaction
(not built) would cut commits per step.

## 3. Recovery time after a crash vs lease length

Two workers are booted; whichever claims the run is hard-killed (SIGKILL / TerminateProcess) once it has
written 10 events. Recovery = time from the kill to the first event written under the new lease. Expected:
between (lease − heartbeat interval) and the full lease, plus up to one 100 ms poll of the surviving worker.

| Lease | Heartbeat every | Recovery p50 | Recovery max | Heartbeat writes per running run per minute |
|---|---|---|---|---|
${rc.map((r) => `| ${r.leaseMs} ms | ${r.heartbeatMs} ms | ${r.recoveryP50Ms} ms | ${r.recoveryMaxMs} ms | ${r.heartbeatWritesPerRunPerMin} |`).join('\n')}

The trade-off: a shorter lease recovers faster but costs more heartbeat writes and makes a slow-but-alive
worker more likely to lose its lease (which is safe because of fencing, but wastes work).

## 4. Wasted LLM work after a crash: durable resume vs restart from scratch

${ww.trials} trials of a ${ww.llmCallsPerRun}-call agent, each crashed at a random write, then resumed.

| | Durable resume | Naive restart |
|---|---|---|
| LLM calls repeated per crash | ${ww.durableRepeatedCallsPerCrash} | ${ww.naiveRepeatedCallsPerCrash} |
| Tokens wasted (% of one clean run) | ${ww.durableWastedTokenPct}% | ${ww.naiveWastedTokenPct}% |

Durable resume repeats at most the one call that was in flight at the crash.

## 5. Storage

| Metric | Value |
|---|---|
| Events written in benchmark 2 | ${st.events} |
| Bytes per event, including indexes | ${st.bytesPerEvent} |
| Average payload size | ${st.avgPayloadBytes} bytes |

**Known limitation:** each \`LlmCompleted\` event stores the full request, so an agent loop's journal grows
quadratically with turns. Size of the LLM event per turn in the research sub-agent:

| Turn | LLM event bytes |
|---|---|
${gr.map((g) => `| ${g.turn} | ${g.llmEventBytes} |`).join('\n')}

The fix (not built yet) is content-addressed message storage: store each message once and reference it by hash.
`;
writeFileSync(path.join(out, 'benchmarks.md'), md);
console.log(md);
process.exit(0);
