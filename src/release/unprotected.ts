import type pg from 'pg';

/**
 * 【比較用】同時実行への対策がない解放処理。
 * 期限切れの席を探してから空席に戻すまでの間に、決済処理が割り込める。
 */
export async function releaseExpiredHoldsUnprotected(
  pool: pg.Pool,
  limit: number,
): Promise<number> {
  const { rows } = await pool.query<{ event_id: number; seat_number: number }>(
    `SELECT event_id, seat_number FROM seats
      WHERE status = 'held' AND hold_expires_at <= now()
      ORDER BY hold_expires_at
      LIMIT $1`,
    [limit],
  );
  for (const { event_id, seat_number } of rows) {
    await pool.query(
      `UPDATE seats SET status = 'available', order_id = NULL, hold_expires_at = NULL
        WHERE event_id = $1 AND seat_number = $2`,
      [event_id, seat_number],
    );
  }
  return rows.length;
}
