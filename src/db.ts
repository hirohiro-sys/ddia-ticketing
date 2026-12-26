import { readFile } from 'node:fs/promises';
import pg from 'pg';

export const DB_POOL_SIZE = 10;

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString, max: DB_POOL_SIZE });
}

/** すべての表を作り直し、初期データを入れる。既存のデータは消える。 */
export async function resetDatabase(pool: pg.Pool): Promise<void> {
  for (const file of ['schema.sql', 'seed.sql']) {
    await pool.query(await readFile(new URL(`../db/${file}`, import.meta.url), 'utf8'));
  }
}

export async function withTransaction<T>(
  pool: pg.Pool,
  run: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let connectionError: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError: Error) => {
      connectionError = rollbackError;
    });
    throw error;
  } finally {
    // ROLLBACKできなかった接続は、使い回さずに破棄する
    client.release(connectionError);
  }
}
