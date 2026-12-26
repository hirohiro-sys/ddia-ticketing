import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import pg from 'pg';
import { createApp } from '../src/app.ts';
import { createPool, DB_POOL_SIZE, resetDatabase } from '../src/db.ts';
import { requireEnv } from '../src/env.ts';
import type { Purchase } from '../src/purchase/common.ts';

export type PurchaseResponse = { status: number; body: { orderId?: string; error?: string } };

export type TestApi = {
  pool: pg.Pool;
  reset: () => Promise<void>;
  /** HTTPで購入を申し込む。 */
  buy: (buyerId: string, seatNumbers: number[]) => Promise<PurchaseResponse>;
  close: () => Promise<void>;
};

async function createDatabaseIfMissing(connectionString: string): Promise<void> {
  const url = new URL(connectionString);
  const database = url.pathname.slice(1);
  url.pathname = '/postgres';
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  try {
    const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      database,
    ]);
    if (rowCount === 0) await client.query(`CREATE DATABASE ${client.escapeIdentifier(database)}`);
  } finally {
    await client.end();
  }
}

/** 指定した購入処理を使うAPIを、テスト用のデータベースにつないで起動する。 */
export async function startTestApi(purchase: Purchase): Promise<TestApi> {
  const connectionString = requireEnv('TEST_DATABASE_URL');
  await createDatabaseIfMissing(connectionString);
  const pool = createPool(connectionString);
  const server = serve({ fetch: createApp(pool, purchase).fetch, port: 0 });
  if (!server.listening) await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  return {
    pool,
    reset: async () => {
      await resetDatabase(pool);
      // 接続を張る時間差で申し込みがばらけないよう、先に全部つないでおく
      await Promise.all(
        Array.from({ length: DB_POOL_SIZE }, () => pool.query('SELECT pg_sleep(0.05)')),
      );
    },
    buy: async (buyerId, seatNumbers) => {
      const response = await fetch(`http://127.0.0.1:${port}/purchases`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ eventId: 1, buyerId, seatNumbers }),
      });
      return {
        status: response.status,
        body: (await response.json()) as PurchaseResponse['body'],
      };
    },
    close: async () => {
      await new Promise((resolve) => {
        server.close(resolve);
        if ('closeAllConnections' in server) server.closeAllConnections();
      });
      await pool.end();
    },
  };
}

/** 200人が同じ1席に同時に申し込む。 */
export function buySameSeatBy200Buyers(api: TestApi): Promise<PurchaseResponse[]> {
  return Promise.all(Array.from({ length: 200 }, (_, i) => api.buy(`buyer-${i + 1}`, [1])));
}

/** 同じ人が別々の10席に、1席ずつ同時に申し込む。 */
export function buyTenSeatsByOneBuyer(api: TestApi): Promise<PurchaseResponse[]> {
  return Promise.all(Array.from({ length: 10 }, (_, i) => api.buy('buyer-1', [i + 1])));
}

export function countStatus(responses: PurchaseResponse[], status: number): number {
  return responses.filter((response) => response.status === status).length;
}

export async function countSoldSeats(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ sold: number }>(
    `SELECT count(*)::int AS sold FROM seats WHERE status = 'sold'`,
  );
  return rows[0]!.sold;
}

export async function countOrders(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ orders: number }>('SELECT count(*)::int AS orders FROM orders');
  return rows[0]!.orders;
}
