import type pg from 'pg';

/**
 * 同じ人の同じ公演に対する処理を、1件ずつ順番に進める。
 * 席をロックする前に呼ぶこと。順番が逆の処理があると、デッドロックが起きうる。
 */
export async function lockEventBuyer(
  client: pg.PoolClient,
  { eventId, buyerId }: { eventId: number; buyerId: string },
): Promise<void> {
  await client.query(
    'INSERT INTO event_buyers (event_id, buyer_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [eventId, buyerId],
  );
  await client.query(
    'SELECT 1 FROM event_buyers WHERE event_id = $1 AND buyer_id = $2 FOR UPDATE',
    [eventId, buyerId],
  );
}
