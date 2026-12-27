import { createPool, withTransaction } from '../src/db.ts';
import { requireEnv } from '../src/env.ts';

/** 負荷テスト用の公演（ID 2、1万席）を足す。db:resetの直後に使う。 */
const pool = createPool(requireEnv('DATABASE_URL'));
await withTransaction(pool, async (client) => {
  await client.query(`INSERT INTO events (id, name) VALUES (2, '負荷テスト用の公演')`);
  await client.query(
    `INSERT INTO seats (event_id, seat_number, price)
     SELECT 2, n, 8000 FROM generate_series(1, 10000) AS n`,
  );
  await client.query(
    `INSERT INTO outbox (type, key, payload)
     VALUES ('seats_registered', '2', '{"eventId": 2, "seatCount": 10000}')`,
  );
});
// 測定の途中で自動の統計更新が始まると、回ごとの条件が変わる
await pool.query('VACUUM ANALYZE');
await pool.end();
