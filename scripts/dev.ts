// `pnpm dev`  : embedded Postgres + API server + 3 workers + dashboard (Vite, hot reload)
// `pnpm demo` : same, but serves the built dashboard from the API server and starts a demo run.
//
// Set DATABASE_URL to use an existing Postgres (Codespaces/CI) instead of the embedded one.
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { startEmbeddedPg } from './embedded-pg.ts';
import { REPO_ROOT, spawnWorker, type WorkerProcess } from '../packages/worker/src/spawn.ts';

const demo = process.argv.includes('--demo');
const children: ChildProcess[] = [];
const workers: WorkerProcess[] = [];

let url = process.env.DATABASE_URL;
let stopPg: (() => Promise<void>) | undefined;
if (!url) {
  const pg = await startEmbeddedPg({ dir: '.data/pg', port: 54329, database: 'ratchet' });
  url = pg.url;
  stopPg = pg.stop;
  console.log(`postgres: ${url}`);
}

const env = {
  ...process.env,
  DATABASE_URL: url,
  RATCHET_DEV: '1',
  LEASE_MS: process.env.LEASE_MS ?? '5000',
  MOCK_LATENCY_MS: process.env.MOCK_LATENCY_MS ?? '600-1400',
};

const run = (name: string, args: string[], cwd = REPO_ROOT) => {
  const p = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const prefix = `[${name}] `;
  p.stdout!.on('data', (b: Buffer) => process.stdout.write(b.toString().replace(/^(?=.)/gm, prefix)));
  p.stderr!.on('data', (b: Buffer) => process.stderr.write(b.toString().replace(/^(?=.)/gm, prefix)));
  children.push(p);
  return p;
};

if (demo) {
  // Build the dashboard once, then the API server serves it.
  await new Promise<void>((resolve, reject) => {
    const vite = path.join(REPO_ROOT, 'packages', 'dashboard', 'node_modules', 'vite', 'bin', 'vite.js');
    const b = spawn(process.execPath, [vite, 'build'], { cwd: path.join(REPO_ROOT, 'packages', 'dashboard'), stdio: 'inherit' });
    b.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`dashboard build failed (${code})`))));
  });
}

run('api', ['--import', 'tsx', 'packages/server/src/main.ts']);
for (const id of ['worker-a', 'worker-b', 'worker-c']) {
  workers.push(
    spawnWorker({
      id,
      databaseUrl: url,
      env: { LEASE_MS: env.LEASE_MS, MOCK_LATENCY_MS: env.MOCK_LATENCY_MS, LOG: 'pretty', POLL_MS: 500 },
      onLine: (l) => process.stdout.write(`${l}\n`),
    }),
  );
}
if (!demo) {
  const vite = path.join(REPO_ROOT, 'packages', 'dashboard', 'node_modules', 'vite', 'bin', 'vite.js');
  run('dashboard', [vite, '--port', '5173', '--strictPort'], path.join(REPO_ROOT, 'packages', 'dashboard'));
}

const dashboardUrl = demo ? 'http://localhost:4000' : 'http://localhost:5173';
setTimeout(async () => {
  if (demo) {
    try {
      await fetch('http://127.0.0.1:4000/api/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workflow: 'research', input: { question: 'How do durable execution engines survive crashes?' } }),
      });
    } catch {
      /* the user can start one from the dashboard */
    }
  }
  console.log(`\n  dashboard: ${dashboardUrl}\n  Ctrl+C to stop\n`);
}, 2500);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  for (const w of workers) w.stop();
  for (const c of children) c.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 1500));
  for (const w of workers) w.kill();
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  await stopPg?.();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
