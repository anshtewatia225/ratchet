// API server entry point. Env: DATABASE_URL, PORT (4000), RATCHET_DEV=1 for kill/spawn endpoints.
import path from 'node:path';
import { PgStore } from '@ratchet/store-pg';
import { buildRuntime } from '@ratchet/worker';
import { REPO_ROOT, spawnWorker } from '@ratchet/worker/spawn';
import { buildServer } from './server.ts';

const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:54329/ratchet';
const store = await PgStore.connect({ connectionString: url, max: 10 });
const { registry } = buildRuntime();
let spawned = 0;

const app = await buildServer({
  store,
  registry,
  dev: process.env.RATCHET_DEV === '1',
  dashboardDir: path.join(REPO_ROOT, 'packages', 'dashboard', 'dist'),
  spawnWorker: async () => {
    const id = `worker-${String.fromCharCode(100 + (spawned++ % 20))}${spawned}`;
    spawnWorker({
      id,
      databaseUrl: url,
      env: {
        LEASE_MS: process.env.LEASE_MS ?? 5000,
        MOCK_LATENCY_MS: process.env.MOCK_LATENCY_MS ?? '600-1400',
        LOG: 'quiet',
      },
    }).proc.unref();
    return id;
  },
});

const port = Number(process.env.PORT ?? 4000);
await app.listen({ port, host: '127.0.0.1' });
console.log(`ratchet api listening on http://localhost:${port}`);

const shutdown = async () => {
  await app.close();
  await store.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
