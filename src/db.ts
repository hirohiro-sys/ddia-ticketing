import { readFile } from 'node:fs/promises';
import pg from 'pg';

export const DB_POOL_SIZE = 10;

export function createPool(connectionString: string, max = DB_POOL_SIZE): pg.Pool {
  return new pg.Pool({ connectionString, max });
}

export function readSql(file: string): Promise<string> {
  return readFile(new URL(`../db/${file}`, import.meta.url), 'utf8');
}

/**
 * すべての表を作り直し、初期データを入れる。既存のデータは消える。
 * beforeCommitは、古い表が消え、新しい表がまだほかの処理から見えない間に呼ぶ。
 */
export async function resetDatabase(
  pool: pg.Pool,
  beforeCommit: () => Promise<void> = async () => {},
): Promise<void> {
  await withTransaction(pool, async (client) => {
    for (const file of ['schema.sql', 'seed.sql']) await client.query(await readSql(file));
    await beforeCommit();
  });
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
