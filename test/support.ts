import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import pg from 'pg';
import { createApp } from '../src/app.ts';
import { createPool, DB_POOL_SIZE, resetDatabase } from '../src/db.ts';
import { requireEnv } from '../src/env.ts';
import type { Hold } from '../src/hold/common.ts';

export type HoldResponse = {
  status: number;
  body: { orderId?: string; status?: string; expiresAt?: string; error?: string };
};

export type TestApi = {
  pool: pg.Pool;
  reset: () => Promise<void>;
  /** HTTPで仮押さえを申し込む。requestKeyを省くと、毎回新しいキーを付ける。 */
  hold: (buyerId: string, seatNumbers: number[], requestKey?: string) => Promise<HoldResponse>;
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

/** 指定した仮押さえ処理を使うAPIを、テスト用のデータベースにつないで起動する。 */
export async function startTestApi(hold: Hold): Promise<TestApi> {
  const connectionString = requireEnv('TEST_DATABASE_URL');
  await createDatabaseIfMissing(connectionString);
  const pool = createPool(connectionString);
  const server = serve({ fetch: createApp(pool, { hold, holdSeconds: 600 }).fetch, port: 0 });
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
    hold: async (buyerId, seatNumbers, requestKey = randomUUID()) => {
      const response = await fetch(`http://127.0.0.1:${port}/holds`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestKey, eventId: 1, buyerId, seatNumbers }),
      });
      return {
        status: response.status,
        body: (await response.json()) as HoldResponse['body'],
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
export function holdSameSeatBy200Buyers(api: TestApi): Promise<HoldResponse[]> {
  return Promise.all(Array.from({ length: 200 }, (_, i) => api.hold(`buyer-${i + 1}`, [1])));
}

/** 同じ人が別々の10席に、1席ずつ同時に申し込む。 */
export function holdTenSeatsByOneBuyer(api: TestApi): Promise<HoldResponse[]> {
  return Promise.all(Array.from({ length: 10 }, (_, i) => api.hold('buyer-1', [i + 1])));
}

export function countStatus(responses: HoldResponse[], status: number): number {
  return responses.filter((response) => response.status === status).length;
}

export async function countTakenSeats(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ taken: number }>(
    `SELECT count(*)::int AS taken FROM seats WHERE status <> 'available'`,
  );
  return rows[0]!.taken;
}

export async function countOrders(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ orders: number }>('SELECT count(*)::int AS orders FROM orders');
  return rows[0]!.orders;
}

/** 同じ申し込みを、同じ要求キーで10件同時に送る。 */
export function sendSameHoldTenTimes(api: TestApi): Promise<HoldResponse[]> {
  return Promise.all(Array.from({ length: 10 }, () => api.hold('buyer-1', [1], 'same-key')));
}

/** 待たずに試せるよう、注文の期限を今にする。 */
export async function expireHold(pool: pg.Pool, orderId: string): Promise<void> {
  await pool.query(
    `WITH expired AS (
       UPDATE orders SET expires_at = clock_timestamp() WHERE id = $1 RETURNING id, expires_at
     )
     UPDATE seats SET hold_expires_at = expired.expires_at
       FROM expired WHERE seats.order_id = expired.id`,
    [orderId],
  );
}
