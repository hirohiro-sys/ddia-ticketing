import type pg from 'pg';
import { withTransaction } from '../db.ts';
import { recordMessage } from '../outbox/record.ts';

type ReleasedSeat = { eventId: number; seatNumber: number; orderId: string };

/**
 * 猶予が終わった仮押さえを、最大limit席まで空席に戻す。戻した席数を返す。
 *
 * ほかの処理がロック中の席は、待たずに飛ばす。飛ばした席は次の回で処理する。
 * ロックを待たないので、トランザクションの開始時刻で止まるnow()で判定してよい。
 */
export function releaseExpiredHolds(pool: pg.Pool, limit: number): Promise<number> {
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<ReleasedSeat>(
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
        WHERE seats.event_id = expired.event_id AND seats.seat_number = expired.seat_number
        RETURNING seats.event_id AS "eventId", seats.seat_number AS "seatNumber",
                  old.order_id AS "orderId"`,
      [limit],
    );
    for (const [orderId, seats] of Map.groupBy(rows, (seat) => seat.orderId)) {
      await recordMessage(client, {
        type: 'seats_released',
        payload: {
          eventId: seats[0]!.eventId,
          orderId,
          seatNumbers: seats.map(({ seatNumber }) => seatNumber),
        },
      });
    }
    return rows.length;
  });
}
