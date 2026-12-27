import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createPool, readSql } from '../src/db.ts';
import { requireEnv } from '../src/env.ts';
import { holdProtected } from '../src/hold/protected.ts';
import { LIST_AVAILABLE_SEATS, listAvailableSeats } from '../src/seats/available.ts';
import { createDatabaseIfMissing, dropDatabase } from '../test/support.ts';

const EVENTS = 100;
const SEATS_PER_EVENT = 10_000;
const ROUNDS = 5;
const SEARCHES_PER_ROUND = 21;
const HOLDS_PER_ROUND = 1_000;

// 公演1と2は検索だけに使い、仮押さえは公演3以降で行う
const SEARCHES = [
  { name: '売れ残りが多い（空席90%）', eventId: 1 },
  { name: '売れ残りが少ない（空席1%）', eventId: 2 },
];

const INDEXES = [
  { name: '一意制約のインデックスだけ', create: undefined },
  {
    name: '購入済み以外の席だけのインデックスを追加',
    create: `CREATE INDEX seats_search_idx ON seats (event_id, seat_number)
              WHERE status IN ('available', 'held')`,
  },
  {
    name: '上に、表示と判定に使う列も含めたもの',
    create: `CREATE INDEX seats_search_idx ON seats (event_id, seat_number)
             INCLUDE (price, status, hold_expires_at)
              WHERE status IN ('available', 'held')`,
  },
];

type PlanNode = { 'Node Type': string; 'Index Name'?: string; Plans?: PlanNode[] };
type Explanation = {
  Plan: PlanNode & { 'Shared Hit Blocks': number; 'Shared Read Blocks': number };
  'Execution Time': number;
};

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return (sorted[Math.floor(middle)]! + sorted[Math.ceil(middle) - 1]!) / 2;
}

function describePlan(node: PlanNode): string {
  const name = node['Index Name'] ? `${node['Node Type']}(${node['Index Name']})` : node['Node Type'];
  return [name, ...(node.Plans ?? []).map(describePlan)].join(' ← ');
}

async function elapsed(run: () => Promise<unknown>): Promise<number> {
  const startedAt = performance.now();
  await run();
  return performance.now() - startedAt;
}

/** 奇数の公演は90%、偶数の公演は1%が空席。1%は仮押さえ中で、残りは購入済み。 */
async function insertSeats(pool: pg.Pool): Promise<void> {
  await pool.query(await readSql('schema.sql'));
  await pool.query(`INSERT INTO events SELECT n, '公演' || n FROM generate_series(1, $1::int) AS n`, [
    EVENTS,
  ]);
  await pool.query(
    `INSERT INTO orders (event_id, buyer_id, seat_numbers, status, payment_due_at, hold_expires_at)
     SELECT event_id, 'initial-' || seat, ARRAY[seat],
            CASE WHEN seat % 100 = 50 THEN 'held' ELSE 'confirmed' END,
            now() + interval '1 day', now() + interval '1 day'
       FROM generate_series(1, $1::int) AS event_id, generate_series(1, $2::int) AS seat
      WHERE CASE WHEN event_id % 2 = 1 THEN seat % 10 = 0 ELSE seat % 100 <> 0 END`,
    [EVENTS, SEATS_PER_EVENT],
  );
  await pool.query(
    `INSERT INTO seats (event_id, seat_number, price, status, order_id, hold_expires_at)
     SELECT event_id, seat, 8000,
            CASE orders.status WHEN 'held' THEN 'held' WHEN 'confirmed' THEN 'sold' ELSE 'available' END,
            orders.id, CASE WHEN orders.status = 'held' THEN orders.hold_expires_at END
       FROM generate_series(1, $1::int) AS event_id
      CROSS JOIN generate_series(1, $2::int) AS seat
       LEFT JOIN (SELECT id, event_id, seat_numbers[1] AS seat, status, hold_expires_at FROM orders)
         AS orders USING (event_id, seat)
      ORDER BY event_id, seat`,
    [EVENTS, SEATS_PER_EVENT],
  );
}

async function explainSearch(pool: pg.Pool, eventId: number): Promise<Explanation> {
  const { rows } = await pool.query<{ 'QUERY PLAN': [Explanation] }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${LIST_AVAILABLE_SEATS}`,
    [eventId],
  );
  return rows[0]!['QUERY PLAN'][0];
}

async function walPosition(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ position: number }>(
    `SELECT (pg_current_wal_insert_lsn() - '0/0'::pg_lsn)::float8 AS position`,
  );
  return rows[0]!.position;
}

const results = INDEXES.map(() => ({
  searches: SEARCHES.map(() => ({ execution: [] as number[], response: [] as number[], blocks: 0, plan: '' })),
  holds: [] as number[],
  walPerHold: [] as number[],
  indexSize: 'なし',
}));

async function measure(pool: pg.Pool, index: number, holdEventId: number): Promise<void> {
  const result = results[index]!;
  await pool.query('DROP INDEX IF EXISTS seats_search_idx');
  const { create } = INDEXES[index]!;
  if (create) {
    await pool.query(create);
    const { rows } = await pool.query<{ size: string }>(
      `SELECT pg_size_pretty(pg_relation_size('seats_search_idx')) AS size`,
    );
    result.indexSize = rows[0]!.size;
  }
  await pool.query('VACUUM ANALYZE seats');

  for (const [i, { eventId }] of SEARCHES.entries()) {
    const search = result.searches[i]!;
    // 1回目は、必要なデータをメモリに載せるために捨てる
    await explainSearch(pool, eventId);
    await listAvailableSeats(pool, eventId);
    for (let n = 0; n < SEARCHES_PER_ROUND; n++) {
      const explanation = await explainSearch(pool, eventId);
      search.execution.push(explanation['Execution Time']);
      search.blocks = explanation.Plan['Shared Hit Blocks'] + explanation.Plan['Shared Read Blocks'];
      search.plan = describePlan(explanation.Plan);
      search.response.push(await elapsed(() => listAvailableSeats(pool, eventId)));
    }
  }

  const { rows: seats } = await pool.query<{ seatNumber: number }>(
    `SELECT seat_number AS "seatNumber" FROM seats
      WHERE event_id = $1 AND status = 'available' ORDER BY random() LIMIT $2`,
    [holdEventId, HOLDS_PER_ROUND],
  );
  await pool.query('CHECKPOINT');
  const walBefore = await walPosition(pool);
  for (const { seatNumber } of seats) {
    const request = {
      requestKey: randomUUID(),
      eventId: holdEventId,
      buyerId: randomUUID(),
      seatNumbers: [seatNumber],
    };
    result.holds.push(
      await elapsed(() => holdProtected(pool, request, { paymentSeconds: 600, graceSeconds: 300 })),
    );
  }
  result.walPerHold.push(((await walPosition(pool)) - walBefore) / seats.length);
}

const databaseUrl = new URL(requireEnv('TEST_DATABASE_URL'));
databaseUrl.pathname = '/ticketing_index';
await createDatabaseIfMissing(databaseUrl.href);
const pool = createPool(databaseUrl.href);
try {
  console.log(`${EVENTS}公演×${SEATS_PER_EVENT.toLocaleString()}席を入れています`);
  await insertSeats(pool);

  // 順番による差が出ないよう、測る順番を毎回ずらす。仮押さえは毎回、別の公演で行う
  for (let round = 0; round < ROUNDS; round++) {
    for (let n = 0; n < INDEXES.length; n++) {
      const holdEventId = 3 + 2 * (round * INDEXES.length + n);
      await measure(pool, (round + n) % INDEXES.length, holdEventId);
    }
  }

  for (const [i, { eventId, name }] of SEARCHES.entries()) {
    const seats = (await listAvailableSeats(pool, eventId))!;
    console.log(`\n空席検索: ${name}、${seats.length.toLocaleString()}席を返す（${ROUNDS * SEARCHES_PER_ROUND}回の中央値）`);
    for (const [index, result] of results.entries()) {
      const { execution, response, blocks, plan } = result.searches[i]!;
      console.log(`  ${INDEXES[index]!.name}`);
      console.log(`    DBの実行時間${median(execution).toFixed(3)}ミリ秒、結果を受け取るまで${median(response).toFixed(2)}ミリ秒、読んだブロック${blocks}個`);
      console.log(`    ${plan}`);
    }
  }

  console.log(`\n仮押さえ1件（${(ROUNDS * HOLDS_PER_ROUND).toLocaleString()}回の中央値。かっこ内は、各回の中央値）`);
  for (const [index, { holds, walPerHold, indexSize }] of results.entries()) {
    const rounds = Array.from({ length: ROUNDS }, (_, round) =>
      median(holds.slice(round * HOLDS_PER_ROUND, (round + 1) * HOLDS_PER_ROUND)).toFixed(2),
    );
    console.log(`  ${INDEXES[index]!.name}`);
    console.log(`    ${median(holds).toFixed(2)}ミリ秒（${rounds.join(', ')}）、WAL${Math.round(median(walPerHold)).toLocaleString()}バイト、追加したインデックスの大きさ${indexSize}`);
  }
} finally {
  await pool.end();
  await dropDatabase(databaseUrl.href);
}
