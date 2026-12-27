import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { KafkaJS } from '@confluentinc/kafka-javascript';
import { serve } from '@hono/node-server';
import pg from 'pg';
import { createApp } from '../src/app.ts';
import { createPool, DB_POOL_SIZE, resetDatabase } from '../src/db.ts';
import { requireEnv } from '../src/env.ts';
import type { Hold } from '../src/hold/common.ts';
import { countUnprocessed, createKafka, ensureTopic } from '../src/kafka.ts';
import { createProducer, publishPending } from '../src/outbox/publish.ts';
import type { ApplyPayment } from '../src/payment/common.ts';
import { applyPayment } from '../src/payment/protected.ts';
import type { AvailableSeat } from '../src/seats/available.ts';
import { applyMessage, type ApplyMessage } from '../src/view/apply.ts';
import { consumeMessages } from '../src/view/consume.ts';
import { clearViews } from '../src/view/rebuild.ts';

export type HoldResponse = {
  status: number;
  body: { orderId?: string; status?: string; paymentDueAt?: string; error?: string };
};

export type PaymentResponse = { status: number; body: { result?: string; error?: string } };

export type SeatsResponse = {
  status: number;
  body: { seats?: AvailableSeat[]; error?: string };
};

export type TestApi = {
  pool: pg.Pool;
  replicaPool: pg.Pool;
  reset: () => Promise<void>;
  /** HTTPで仮押さえを申し込む。requestKeyを省くと、毎回新しいキーを付ける。 */
  hold: (buyerId: string, seatNumbers: number[], requestKey?: string) => Promise<HoldResponse>;
  /** HTTPで決済通知を送る。notificationIdを省くと、毎回新しいIDを付ける。 */
  pay: (orderId: string, paidAt: Date, notificationId?: string) => Promise<PaymentResponse>;
  /** HTTPで空席表示を開く。 */
  listSeats: (eventId?: number | string) => Promise<SeatsResponse>;
  /** 主DBの今の内容が、読み取り用DBに写り終わるまで待つ。 */
  waitForReplica: () => Promise<void>;
  close: () => Promise<void>;
};

/** 接続先のデータベースではなく、postgresデータベースにつないで実行する。 */
async function administerDatabase(
  connectionString: string,
  run: (client: pg.Client, database: string) => Promise<void>,
): Promise<void> {
  const url = new URL(connectionString);
  const database = url.pathname.slice(1);
  url.pathname = '/postgres';
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  try {
    await run(client, database);
  } finally {
    await client.end();
  }
}

export function createDatabaseIfMissing(connectionString: string): Promise<void> {
  return administerDatabase(connectionString, async (client, database) => {
    const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      database,
    ]);
    if (rowCount === 0) await client.query(`CREATE DATABASE ${client.escapeIdentifier(database)}`);
  });
}

export function dropDatabase(connectionString: string): Promise<void> {
  return administerDatabase(connectionString, async (client, database) => {
    await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(database)}`);
  });
}

/** 指定した仮押さえ処理を使うAPIを、テスト用のデータベースにつないで起動する。 */
export async function startTestApi(
  hold: Hold,
  payment: ApplyPayment = applyPayment,
  maxWaiting?: number,
): Promise<TestApi> {
  const connectionString = requireEnv('TEST_DATABASE_URL');
  await createDatabaseIfMissing(connectionString);
  const pool = createPool(connectionString);
  const replicaPool = createPool(requireEnv('TEST_REPLICA_DATABASE_URL'));
  const app = createApp(pool, {
    replicaPool,
    hold,
    holdDuration: { paymentSeconds: 600, graceSeconds: 300 },
    applyPayment: payment,
    maxWaiting,
  });
  const server = serve({ fetch: app.fetch, port: 0 });
  if (!server.listening) await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  async function post<Body>(path: string, body: unknown): Promise<{ status: number; body: Body }> {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Body };
  }

  return {
    pool,
    replicaPool,
    reset: async () => {
      await resetDatabase(pool);
      // 接続を張る時間差で申し込みがばらけないよう、先に全部つないでおく
      await Promise.all(
        Array.from({ length: DB_POOL_SIZE }, () => pool.query('SELECT pg_sleep(0.05)')),
      );
    },
    hold: (buyerId, seatNumbers, requestKey = randomUUID()) =>
      post('/holds', { requestKey, eventId: 1, buyerId, seatNumbers }),
    pay: (orderId, paidAt, notificationId = randomUUID()) =>
      post('/payment-notifications', { notificationId, orderId, paidAt }),
    listSeats: async (eventId = 1) => {
      const response = await fetch(`http://127.0.0.1:${port}/events/${eventId}/seats`);
      return { status: response.status, body: (await response.json()) as SeatsResponse['body'] };
    },
    waitForReplica: () => waitForReplica(pool, replicaPool),
    close: async () => {
      await new Promise((resolve) => {
        server.close(resolve);
        if ('closeAllConnections' in server) server.closeAllConnections();
      });
      await pool.end();
      await replicaPool.end();
    },
  };
}

async function waitForReplica(pool: pg.Pool, replicaPool: pg.Pool): Promise<void> {
  const { rows } = await pool.query<{ position: string }>(
    'SELECT pg_current_wal_insert_lsn() AS position',
  );
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const { rowCount } = await replicaPool.query(
        'SELECT 1 WHERE pg_last_wal_replay_lsn() >= $1::pg_lsn',
        [rows[0]!.position],
      );
      if (rowCount === 1) return;
    } catch (error) {
      // 作ったばかりのデータベースは、写り終わるまで接続できない
      const databaseIsMissing = error instanceof pg.DatabaseError && error.code === '3D000';
      if (!databaseIsMissing) throw error;
    }
    await sleep(20);
  }
  throw new Error('30秒待っても、読み取り用DBが追いつかない');
}

/** 200人が同じ1席に同時に申し込む。 */
export function holdSameSeatBy200Buyers(api: TestApi): Promise<HoldResponse[]> {
  return Promise.all(Array.from({ length: 200 }, (_, i) => api.hold(`buyer-${i + 1}`, [1])));
}

/** 同じ人が別々の10席に、1席ずつ同時に申し込む。 */
export function holdTenSeatsByOneBuyer(api: TestApi): Promise<HoldResponse[]> {
  return Promise.all(Array.from({ length: 10 }, (_, i) => api.hold('buyer-1', [i + 1])));
}

export function countStatus(responses: { status: number }[], status: number): number {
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

/** 支払いの期限が過ぎ、猶予の途中になった状態を作る。 */
export function startGracePeriod(pool: pg.Pool, orderId: string): Promise<void> {
  return moveHoldExpiry(pool, orderId, 240);
}

/** 猶予も終わり、席を空けてよい状態を作る。 */
export function expireHold(pool: pg.Pool, orderId: string): Promise<void> {
  return moveHoldExpiry(pool, orderId, 0);
}

/** 席を空ける時刻を今からseconds秒後に、支払いの期限をその5分前に動かす。 */
async function moveHoldExpiry(pool: pg.Pool, orderId: string, seconds: number): Promise<void> {
  await pool.query(
    `WITH moved AS (
       UPDATE orders
          SET hold_expires_at = expiry, payment_due_at = expiry - interval '5 minutes'
         FROM (SELECT clock_timestamp() + make_interval(secs => $2) AS expiry)
        WHERE id = $1
        RETURNING id, hold_expires_at
     )
     UPDATE seats SET hold_expires_at = moved.hold_expires_at
       FROM moved WHERE seats.order_id = moved.id`,
    [orderId, seconds],
  );
}

/** 期限を動かした注文でも、必ず期限内になる支払い時刻。 */
export function paidInTime(): Date {
  return new Date(Date.now() - 10 * 60 * 1000);
}

export async function getOrderStatus(pool: pg.Pool, orderId: string): Promise<string> {
  const { rows } = await pool.query<{ status: string }>('SELECT status FROM orders WHERE id = $1', [
    orderId,
  ]);
  return rows[0]!.status;
}

export type SeatState = { status: string; orderId: string | null };

export async function getSeat(pool: pg.Pool, seatNumber: number): Promise<SeatState> {
  const { rows } = await pool.query<SeatState>(
    'SELECT status, order_id AS "orderId" FROM seats WHERE seat_number = $1',
    [seatNumber],
  );
  return rows[0]!;
}

export type ViewPipeline = {
  topic: string;
  producer: KafkaJS.Producer;
  /** outboxに残っているイベントをすべてKafkaへ送り、送った件数を返す。 */
  publishAll: () => Promise<number>;
  /** Kafkaに届いているイベントを、ビュー更新プロセスがすべて処理するまで待つ。 */
  waitForViews: () => Promise<void>;
  stopConsumer: () => Promise<void>;
  startConsumer: () => Promise<void>;
  /** ビューを空にし、読み取り位置を先頭に戻す。 */
  clearViews: () => Promise<void>;
  close: () => Promise<void>;
};

/** 専用のトピックを作り、ビュー更新プロセスと同じ処理を動かす。 */
export async function startViewPipeline(
  pool: pg.Pool,
  apply: ApplyMessage = applyMessage,
  afterApply?: () => Promise<void>,
): Promise<ViewPipeline> {
  const kafka = createKafka(requireEnv('KAFKA_BROKERS'));
  const topic = `test-${randomUUID()}`;
  const groupId = topic;
  await ensureTopic(kafka, topic);
  const producer = createProducer(kafka);
  await producer.connect();
  const startConsumer = () => consumeMessages(kafka, pool, { topic, groupId, apply, afterApply });
  let consumer = await startConsumer();
  const admin = kafka.admin();
  await admin.connect();

  return {
    topic,
    producer,
    publishAll: async () => {
      let total = 0;
      for (;;) {
        const published = await publishPending(pool, producer, topic, 100);
        if (published === 0) return total;
        total += published;
      }
    },
    waitForViews: async () => {
      const deadline = Date.now() + 30_000;
      while ((await countUnprocessed(admin, { topic, groupId })) > 0) {
        if (Date.now() > deadline) throw new Error('30秒待っても、ビューの更新が終わらない');
        await sleep(50);
      }
    },
    stopConsumer: () => consumer.disconnect(),
    startConsumer: async () => {
      consumer = await startConsumer();
    },
    clearViews: () => clearViews(pool, admin, groupId),
    close: async () => {
      await consumer.disconnect();
      await producer.disconnect();
      await admin.deleteTopics({ topics: [topic] });
      await admin.disconnect();
    },
  };
}
