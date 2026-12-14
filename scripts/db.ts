// `pnpm db:start`: runs embedded Postgres on port 54329 until Ctrl+C.
// `pnpm db:reset`: deletes the local data directory.
import { rmSync } from 'node:fs';
import { startEmbeddedPg } from './embedded-pg.ts';

const DATA_DIR = '.data/pg';
const cmd = process.argv[2] ?? 'start';

if (cmd === 'reset') {
  rmSync(DATA_DIR, { recursive: true, force: true });
  console.log(`removed ${DATA_DIR}`);
} else {
  const pg = await startEmbeddedPg({ dir: DATA_DIR, port: 54329, database: 'ratchet' });
  console.log(`postgres running: ${pg.url}`);
  console.log('Ctrl+C to stop');
  const shutdown = async () => {
    await pg.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  setInterval(() => {}, 1 << 30);
}
