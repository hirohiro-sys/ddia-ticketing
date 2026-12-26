import { createPool, resetDatabase } from '../src/db.ts';
import { requireEnv } from '../src/env.ts';

const pool = createPool(requireEnv('DATABASE_URL'));
await resetDatabase(pool);
await pool.end();
console.log('表を作り直し、初期データを入れました');
