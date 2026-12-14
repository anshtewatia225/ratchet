// pnpm chaos [--runs 500] [--workers 6] [--concurrency 6] [--seed 1] [--kill-every 1500]
//            [--crash 0.004] [--pause 0.0015] [--lease 2000] [--timeout 900000] [--out docs/results]
import { parseArgs } from 'node:util';
import { runChaos } from './harness.ts';

const { values } = parseArgs({
  options: {
    runs: { type: 'string', default: '500' },
    workers: { type: 'string', default: '6' },
    concurrency: { type: 'string', default: '6' },
    seed: { type: 'string', default: '1' },
    'kill-every': { type: 'string', default: '1500' },
    crash: { type: 'string', default: '0.004' },
    pause: { type: 'string', default: '0.0015' },
    lease: { type: 'string', default: '2000' },
    timeout: { type: 'string', default: '900000' },
    out: { type: 'string', default: 'docs/results' },
    'no-write': { type: 'boolean', default: false },
  },
});

const report = await runChaos({
  runs: Number(values.runs),
  workers: Number(values.workers),
  concurrency: Number(values.concurrency),
  seed: Number(values.seed),
  killEveryMs: Number(values['kill-every']),
  crashProbability: Number(values.crash),
  pauseProbability: Number(values.pause),
  leaseMs: Number(values.lease),
  timeoutMs: Number(values.timeout),
  out: values['no-write'] ? undefined : values.out,
  databaseUrl: process.env.CHAOS_DATABASE_URL,
});

console.log('');
for (const i of report.invariants) console.log(`${i.ok ? 'PASS' : 'FAIL'}  ${i.name}  (${i.detail})`);
console.log(`${report.oracle.mismatches.length === 0 ? 'PASS' : 'FAIL'}  Results equal fault-free oracle  (${report.oracle.compared} compared)`);
for (const m of report.oracle.mismatches.slice(0, 10)) console.log(`      ${m}`);
console.log('');
console.log(
  `runs ${report.runs.total} (${report.runs.roots} roots) · kills ${report.faults.externalKills} · self-crashes ${report.faults.selfCrashes} · zombies ${report.faults.zombiePauses} (fenced ${report.faults.staleWritesRejected}) · llm calls ${report.llm.calls} (re-issued ${report.llm.reissuedAfterFailover}) · ${(report.durationMs / 1000).toFixed(1)}s`,
);
console.log(report.passed ? '\nCHAOS PASSED' : '\nCHAOS FAILED');
process.exit(report.passed ? 0 : 1);
