import { setTimeout as sleep } from 'node:timers/promises';
import { createPool } from '../src/db.ts';
import { requireEnv } from '../src/env.ts';
import { countUnprocessed, createKafka, TOPIC, VIEW_GROUP_ID, withAdmin } from '../src/kafka.ts';

/**
 * ビューの内容を、公演ごとに1行で出す。
 * --waitを付けると、残っているイベントをすべて反映し終えるまで待ってから出す。
 */
const WAIT_LIMIT_MS = 10 * 60 * 1000;

const pool = createPool(requireEnv('DATABASE_URL'));

async function countUnsent(): Promise<number> {
  const { rows } = await pool.query<{ unsent: number }>(
    'SELECT count(*)::int AS unsent FROM outbox WHERE sent_at IS NULL',
  );
  return rows[0]!.unsent;
}

if (process.argv.includes('--wait')) {
  await withAdmin(createKafka(requireEnv('KAFKA_BROKERS')), async (admin) => {
    const deadline = Date.now() + WAIT_LIMIT_MS;
    while (
      (await countUnsent()) > 0 ||
      (await countUnprocessed(admin, { topic: TOPIC, groupId: VIEW_GROUP_ID })) > 0
    ) {
      if (Date.now() > deadline) throw new Error('10分待っても、ビューの更新が終わらない');
      await sleep(200);
    }
  });
}

const { rows } = await pool.query<{ eventId: number; seats: number | null; sales: string | null }>(
  `SELECT event_id AS "eventId", available_seats AS seats, amount AS sales
     FROM available_seat_counts FULL JOIN sales_totals USING (event_id)
    ORDER BY event_id`,
);
await pool.end();
for (const { eventId, seats, sales } of rows) {
  console.log(`公演${eventId}: 空席数 ${seats}、売上 ${sales}`);
}
