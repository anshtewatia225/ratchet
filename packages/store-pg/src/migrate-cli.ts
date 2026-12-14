import pg from 'pg';
import { migrate } from './migrations.ts';

const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:54329/ratchet';
const pool = new pg.Pool({ connectionString: url });
const applied = await migrate(pool);
console.log(applied.length ? `applied migrations: ${applied.join(', ')}` : 'schema up to date');
await pool.end();
