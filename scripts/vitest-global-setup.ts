// Starts one embedded Postgres for the whole test run, unless TEST_DATABASE_URL is set (CI).
// Each Postgres test file creates its own database (see packages/store-pg/test/helpers.ts).
import type { TestProject } from 'vitest/node';
import { startEmbeddedPg, type EmbeddedPgHandle } from './embedded-pg.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    pgAdminUrl: string;
  }
}

let handle: EmbeddedPgHandle | undefined;

export async function setup(project: TestProject) {
  let adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) {
    handle = await startEmbeddedPg({ dir: '.data/pg-test', port: 54331, database: 'postgres', fresh: true });
    adminUrl = handle.url;
  }
  project.provide('pgAdminUrl', adminUrl);
}

export async function teardown() {
  await handle?.stop();
}
