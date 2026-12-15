// Worker process entry point. Configuration comes from the environment:
//   DATABASE_URL, WORKER_ID, WORKER_CONCURRENCY, LEASE_MS, HEARTBEAT_MS, POLL_MS
//   MOCK_LATENCY_MS="min-max", MOCK_FAULTS='{"rateLimit":0.1}'
//   RATCHET_CHAOS=1 (record effects in chaos tables)
//   RATCHET_FAULT_CRASH_PROB, RATCHET_FAULT_PAUSE_PROB, RATCHET_FAULT_PAUSE_MS, RATCHET_FAULT_SEED
//   RATCHET_FAULT_CRASH_BEFORE="ToolCompleted:shell" (hard-kill before that event is written)
//   RATCHET_SANDBOX_ROOT (agent worktrees; default .data/sandboxes), OPENROUTER_API_KEY
//   RATCHET_LLM_BACKOFF_MS, RATCHET_LLM_MAX_ATTEMPTS (retries of rate-limited or failed LLM calls)
//   LOG=json|pretty|quiet
import { PgStore } from '@ratchet/store-pg';
import { CHAOS_TABLES_SQL } from '@ratchet/chaos';
import { faultHooks, parseCrashBefore } from './faults.ts';
import { buildRuntime, parseRange } from './runtime.ts';
import { Worker } from './worker.ts';

const env = process.env;
const num = (k: string, d: number) => (env[k] !== undefined && env[k] !== '' ? Number(env[k]) : d);
const logMode = env.LOG ?? 'pretty';
let workerId = env.WORKER_ID ?? `worker-${process.pid}`;

const log = (msg: string, data: Record<string, unknown> = {}) => {
  if (logMode === 'quiet') return;
  if (logMode === 'json') {
    process.stdout.write(JSON.stringify({ t: new Date().toISOString(), w: workerId, msg, ...data }) + '\n');
  } else {
    const extra = Object.entries(data)
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(' ');
    process.stdout.write(`[${workerId}] ${msg} ${extra}\n`);
  }
};

async function connect(): Promise<PgStore> {
  const url = env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:54329/ratchet';
  for (let i = 0; ; i++) {
    try {
      return await PgStore.connect({ connectionString: url, max: Math.max(4, num('WORKER_CONCURRENCY', 8) + 2) });
    } catch (e) {
      if (i >= 20) throw e;
      log('waiting for database', { error: (e as Error).message });
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

const store = await connect();
const chaos = env.RATCHET_CHAOS === '1';
if (chaos) await store.pool.query(CHAOS_TABLES_SQL);

const runtime = buildRuntime({
  chaosPool: chaos ? store.pool : undefined,
  mockLatencyMs: parseRange(env.MOCK_LATENCY_MS, [0, 0]),
  mockFaults: env.MOCK_FAULTS ? JSON.parse(env.MOCK_FAULTS) : undefined,
  seed: num('RATCHET_FAULT_SEED', process.pid),
  sandboxRoot: env.RATCHET_SANDBOX_ROOT,
});

const worker = new Worker({
  store,
  id: workerId,
  concurrency: num('WORKER_CONCURRENCY', 8),
  leaseMs: num('LEASE_MS', 15_000),
  heartbeatMs: env.HEARTBEAT_MS ? Number(env.HEARTBEAT_MS) : undefined,
  pollMs: num('POLL_MS', 1000),
  log,
  executor: {
    ...runtime,
    ...(env.RATCHET_LLM_BACKOFF_MS ? { backoffBaseMs: Number(env.RATCHET_LLM_BACKOFF_MS) } : {}),
    ...(env.RATCHET_LLM_MAX_ATTEMPTS ? { llmMaxAttempts: Number(env.RATCHET_LLM_MAX_ATTEMPTS) } : {}),
    hooks: faultHooks(
      {
        crashProbability: num('RATCHET_FAULT_CRASH_PROB', 0),
        pauseProbability: num('RATCHET_FAULT_PAUSE_PROB', 0),
        pauseMs: num('RATCHET_FAULT_PAUSE_MS', 5000),
        seed: num('RATCHET_FAULT_SEED', process.pid),
        crashAtWrite: env.RATCHET_FAULT_CRASH_AT_WRITE ? Number(env.RATCHET_FAULT_CRASH_AT_WRITE) : undefined,
        pauseAtWrite: env.RATCHET_FAULT_PAUSE_AT_WRITE ? Number(env.RATCHET_FAULT_PAUSE_AT_WRITE) : undefined,
        crashBefore: parseCrashBefore(env.RATCHET_FAULT_CRASH_BEFORE),
      },
      { log: (m) => log(m) },
    ),
  },
});
workerId = worker.id;
await worker.start();

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await worker.stop();
  await store.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
