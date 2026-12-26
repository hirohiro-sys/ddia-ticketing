import type pg from 'pg';

/**
 * 猶予が終わった仮押さえを、最大limit席まで空席に戻す。戻した席数を返す。
 *
 * ほかの処理がロック中の席は、待たずに飛ばす。飛ばした席は次の回で処理する。
 * 1文だけのトランザクションなので、now()は文の開始時刻になる。
 */
export async function releaseExpiredHolds(pool: pg.Pool, limit: number): Promise<number> {
  const { rowCount } = await pool.query(
    `WITH expired AS (
       SELECT event_id, seat_number
         FROM seats
        WHERE status = 'held' AND hold_expires_at <= now()
        ORDER BY hold_expires_at
        LIMIT $1
          FOR UPDATE SKIP LOCKED
     )
     UPDATE seats SET status = 'available', order_id = NULL, hold_expires_at = NULL
       FROM expired
      WHERE seats.event_id = expired.event_id AND seats.seat_number = expired.seat_number`,
    [limit],
  );
  return rowCount ?? 0;
}
