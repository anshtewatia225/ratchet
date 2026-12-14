// Multi-process chaos harness: N real worker processes against real Postgres, hard-killed at
// random, crashing themselves at write boundaries, and freezing past their leases (zombies).
// When every run has finished, invariants are checked against the event log AND against the
// external world (effects table), and results are compared with a fault-free oracle.
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { isTerminalStatus, prng, type RunRecord } from '@ratchet/core';
import { PgStore } from '@ratchet/store-pg';
import { spawnWorker, REPO_ROOT, type WorkerProcess } from '../../worker/src/spawn.ts';
import { startEmbeddedPg } from '../../../scripts/embedded-pg.ts';
import { oracle, resolveForChaos, type ChaosInput } from './driver.ts';
import { CHAOS_TABLES_SQL, PgEffects } from './runtime.ts';
import { countOps, generateSpec } from './spec.ts';
import { checkInvariants, type InvariantResult } from './invariants.ts';

export interface ChaosOptions {
  runs: number;
  workers: number;
  concurrency: number;
  seed: number;
  /** Mean interval between external hard kills. */
  killEveryMs: number;
  /** Per-write probability that a worker crashes itself (before or after the write). */
  crashProbability: number;
  /** Per-write probability that a worker freezes past its lease. */
  pauseProbability: number;
  leaseMs: number;
  timeoutMs: number;
  out?: string;
  databaseUrl?: string;
  quiet?: boolean;
}

export interface ChaosReport {
  config: ChaosOptions;
  environment: Record<string, string>;
  durationMs: number;
  runs: { roots: number; total: number; ops: Record<string, number>; byStatus: Record<string, number> };
  faults: { externalKills: number; selfCrashes: number; zombiePauses: number; staleWritesRejected: number; workerProcesses: number };
  llm: { calls: number; reissuedAfterFailover: number; reissuedTokens: number; totalTokens: number };
  oracle: { compared: number; mismatches: string[] };
  invariants: InvariantResult[];
  passed: boolean;
}

export async function runChaos(opts: ChaosOptions): Promise<ChaosReport> {
  const say = (m: string) => !opts.quiet && console.log(m);
  const t0 = Date.now();
  let stopPg: (() => Promise<void>) | undefined;
  let url = opts.databaseUrl;
  if (url) {
    // Fresh database on the given server.
    const name = `chaos_${Date.now()}`;
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const u = new URL(url);
    u.pathname = `/${name}`;
    url = u.toString();
  } else {
    const h = await startEmbeddedPg({ dir: '.data/pg-chaos', port: 54335, database: 'chaos', fresh: true });
    url = h.url;
    stopPg = h.stop;
  }
  const store = await PgStore.connect({ connectionString: url, max: 10 });
  await store.pool.query(CHAOS_TABLES_SQL);
  const effects = new PgEffects(store.pool);

  // Workload.
  const rand = prng(opts.seed);
  const inputs: ChaosInput[] = Array.from({ length: opts.runs }, (_, i) => {
    const s = opts.seed * 1000 + i;
    return { id: `chaos-${String(i).padStart(4, '0')}`, ops: generateSpec(s), seed: `s${s}` };
  });
  const ops: Record<string, number> = {};
  for (const i of inputs) for (const [k, v] of Object.entries(countOps(i.ops))) ops[k] = (ops[k] ?? 0) + v;
  for (const i of inputs) {
    await store.createRun({ id: i.id, workflow: 'chaos', workflowVersion: 1, input: { ops: i.ops, seed: i.seed } });
  }
  say(`created ${inputs.length} root runs (${JSON.stringify(ops)})`);

  // Workers.
  const faults = { externalKills: 0, selfCrashes: 0, zombiePauses: 0, staleWritesRejected: 0, workerProcesses: 0 };
  const live = new Map<string, WorkerProcess>();
  const killedByUs = new Set<string>();
  let stopping = false;
  let n = 0;
  const spawnOne = () => {
    const id = `cw-${++n}`;
    faults.workerProcesses++;
    const w = spawnWorker({
      id,
      databaseUrl: url!,
      env: {
        RATCHET_CHAOS: 1,
        LOG: 'json',
        LEASE_MS: opts.leaseMs,
        HEARTBEAT_MS: Math.floor(opts.leaseMs / 4),
        POLL_MS: 150,
        WORKER_CONCURRENCY: opts.concurrency,
        MOCK_LATENCY_MS: '2-25',
        MOCK_FAULTS: JSON.stringify({ rateLimit: 0.04, serverError: 0.03, timeout: 0.02 }),
        RATCHET_FAULT_CRASH_PROB: opts.crashProbability,
        RATCHET_FAULT_PAUSE_PROB: opts.pauseProbability,
        RATCHET_FAULT_PAUSE_MS: opts.leaseMs * 2,
        RATCHET_FAULT_SEED: Math.floor(rand() * 1e9),
      },
      onLine: (line) => {
        if (line.includes('fault: pausing')) faults.zombiePauses++;
        if (line.includes('"status":"abandoned"') && line.includes('lease lost')) faults.staleWritesRejected++;
      },
    });
    live.set(id, w);
    void w.exited.then(() => {
      live.delete(id);
      if (!killedByUs.has(id)) faults.selfCrashes++;
      if (!stopping) setTimeout(spawnOne, 100 + Math.floor(rand() * 300));
    });
  };
  for (let i = 0; i < opts.workers; i++) spawnOne();

  // External killer.
  const killer = setInterval(() => {
    const ids = [...live.keys()];
    if (!ids.length || rand() > 0.9) return;
    const id = ids[Math.floor(rand() * ids.length)]!;
    killedByUs.add(id);
    faults.externalKills++;
    live.get(id)?.kill();
  }, opts.killEveryMs);

  // Approver: a human answering approvals and checking the external world for unknown outcomes.
  const approver = setInterval(async () => {
    try {
      for (const s of await store.listSignals({ status: 'pending' })) await resolveForChaos(store, effects, s);
    } catch {
      /* next tick */
    }
  }, 200);

  // Wait.
  let lastLog = 0;
  for (;;) {
    const all = await store.listRuns({ limit: 100_000 });
    const open = all.filter((r) => !isTerminalStatus(r.status)).length;
    if (open === 0) break;
    if (Date.now() - t0 > opts.timeoutMs) {
      say(`timeout with ${open} runs open`);
      break;
    }
    if (Date.now() - lastLog > 5000) {
      lastLog = Date.now();
      say(`  ${all.length - open}/${all.length} runs done · kills ${faults.externalKills} · self-crashes ${faults.selfCrashes} · zombies ${faults.zombiePauses}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  stopping = true;
  clearInterval(killer);
  clearInterval(approver);
  for (const w of live.values()) {
    killedByUs.add(w.id);
    w.kill();
  }
  // Give zombies time to wake up and be fenced off, so their attempts are counted.
  await new Promise((r) => setTimeout(r, Math.min(opts.leaseMs * 2, 4000)));
  const durationMs = Date.now() - t0;

  // Oracle comparison.
  say('running fault-free oracle…');
  const expected = await oracle(inputs);
  const mismatches: string[] = [];
  for (const i of inputs) {
    const got = (await store.getRun(i.id))!;
    const exp = expected.get(i.id)!;
    if (got.status !== exp.status || JSON.stringify(got.result) !== JSON.stringify(exp.result)) {
      mismatches.push(`${i.id}: expected ${exp.status} ${JSON.stringify(exp.result)}, got ${got.status} ${JSON.stringify(got.result)}`);
    }
  }

  const invariants = await checkInvariants(store);
  const allRuns: RunRecord[] = await store.listRuns({ limit: 100_000 });
  const byStatus: Record<string, number> = {};
  for (const r of allRuns.filter((r) => !r.parentRunId)) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  const llm = (
    await store.pool.query<{ calls: string; reissued: string; reissued_tokens: string; tokens: string }>(
      `SELECT COALESCE(SUM(calls),0) calls, COALESCE(SUM(calls - 1),0) reissued,
              COALESCE(SUM(CASE WHEN calls > 1 THEN input_tokens * (calls - 1) / calls ELSE 0 END),0) reissued_tokens,
              COALESCE(SUM(input_tokens),0) tokens
       FROM chaos_llm_calls`,
    )
  ).rows[0]!;

  const report: ChaosReport = {
    config: { ...opts, databaseUrl: undefined },
    environment: {
      os: `${os.type()} ${os.release()}`,
      cpu: os.cpus()[0]?.model ?? 'unknown',
      cores: String(os.cpus().length),
      node: process.version,
      postgres: (await store.pool.query<{ v: string }>("SELECT current_setting('server_version') AS v")).rows[0]!.v,
    },
    durationMs,
    runs: { roots: inputs.length, total: allRuns.length, ops, byStatus },
    faults,
    llm: {
      calls: Number(llm.calls),
      reissuedAfterFailover: Number(llm.reissued),
      reissuedTokens: Number(llm.reissued_tokens),
      totalTokens: Number(llm.tokens),
    },
    oracle: { compared: inputs.length, mismatches },
    invariants,
    passed: mismatches.length === 0 && invariants.every((i) => i.ok),
  };

  await store.close();
  await stopPg?.();
  if (opts.out) writeReport(report, opts.out);
  return report;
}

function writeReport(r: ChaosReport, out: string) {
  const dir = path.resolve(REPO_ROOT, out);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'chaos.json'), JSON.stringify(r, null, 2) + '\n');
  const md = [
    '# Chaos test results',
    '',
    `Generated by \`pnpm chaos\` (seed ${r.config.seed}). **Result: ${r.passed ? 'PASS' : 'FAIL'}.**`,
    '',
    '## What was done to the system',
    '',
    '| | |',
    '|---|---|',
    `| Root runs (generated workflows) | ${r.runs.roots} |`,
    `| Total runs incl. child runs | ${r.runs.total} |`,
    `| Operations generated | ${Object.entries(r.runs.ops).map(([k, v]) => `${k} ${v}`).join(', ')} |`,
    `| Worker processes started | ${r.faults.workerProcesses} (${r.config.workers} alive at a time, concurrency ${r.config.concurrency}) |`,
    `| External hard kills (SIGKILL / TerminateProcess) | ${r.faults.externalKills} |`,
    `| Self-crashes at write boundaries | ${r.faults.selfCrashes} |`,
    `| Zombie pauses (process frozen for 2× lease) | ${r.faults.zombiePauses} |`,
    `| Zombie executions fenced off (stale-epoch write rejected) | ${r.faults.staleWritesRejected} |`,
    `| Injected LLM provider errors | 429: 4%, 500: 3%, timeout: 2% of calls |`,
    `| Lease | ${r.config.leaseMs} ms |`,
    `| Wall time | ${(r.durationMs / 1000).toFixed(1)} s |`,
    '',
    '## Invariants',
    '',
    '| Invariant | Result | Detail |',
    '|---|---|---|',
    ...r.invariants.map((i) => `| ${i.name} | ${i.ok ? 'pass' : '**FAIL**'} | ${i.detail} |`),
    `| Every root run's result equals a fault-free run of the same workflow | ${r.oracle.mismatches.length === 0 ? 'pass' : '**FAIL**'} | ${r.oracle.compared} compared, ${r.oracle.mismatches.length} mismatches |`,
    '',
    '## LLM calls',
    '',
    `- ${r.llm.calls} LLM calls in total.`,
    `- ${r.llm.reissuedAfterFailover} were re-issued after a worker died or froze mid-call (${((r.llm.reissuedAfterFailover / Math.max(1, r.llm.calls)) * 100).toFixed(2)}% of calls, ~${r.llm.reissuedTokens} of ${r.llm.totalTokens} input tokens).`,
    '- No completed LLM call was ever repeated: a call is only re-issued if no result was journaled before the worker was lost (see invariant "LLM calls re-issued only after the lease changed hands").',
    '',
    '## Environment',
    '',
    ...Object.entries(r.environment).map(([k, v]) => `- ${k}: ${v}`),
    '',
  ].join('\n');
  writeFileSync(path.join(dir, 'chaos.md'), md);
}
