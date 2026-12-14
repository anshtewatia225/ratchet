// Dev/test helper: runs a real Postgres server from npm-downloaded binaries.
// No Docker and no admin rights needed. In CI/Codespaces, DATABASE_URL points at a container instead.
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

export interface EmbeddedPgHandle {
  url: string;
  stop: () => Promise<void>;
}

export async function startEmbeddedPg(opts: {
  dir: string;
  port: number;
  database: string;
  fresh?: boolean;
}): Promise<EmbeddedPgHandle> {
  const dir = path.resolve(opts.dir);
  if (opts.fresh && existsSync(dir)) rmSync(dir, { recursive: true, force: true });

  const server = new EmbeddedPostgres({
    databaseDir: dir,
    user: 'postgres',
    password: 'postgres',
    port: opts.port,
    persistent: true,
    onLog: () => {},
    onError: () => {},
    postgresFlags: ['-c', 'max_connections=300', '-c', 'fsync=on'],
  });

  if (!existsSync(path.join(dir, 'PG_VERSION'))) await server.initialise();
  await server.start();

  const admin = new pg.Client({
    connectionString: `postgres://postgres:postgres@localhost:${opts.port}/postgres`,
  });
  await admin.connect();
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [opts.database]);
  if (exists.rowCount === 0) await admin.query(`CREATE DATABASE "${opts.database}"`);
  await admin.end();

  return {
    url: `postgres://postgres:postgres@localhost:${opts.port}/${opts.database}`,
    stop: () => server.stop(),
  };
}
