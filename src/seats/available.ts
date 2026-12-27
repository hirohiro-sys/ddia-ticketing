import type pg from 'pg';
import { SEAT_IS_TAKEABLE } from '../hold/common.ts';

export type AvailableSeat = { seatNumber: number; price: number };

/** 仮押さえできる席を探すSQL。猶予が終わり、まだ解放されていない席も含む。 */
export const LIST_AVAILABLE_SEATS = `
  SELECT seat_number AS "seatNumber", price
    FROM seats
   WHERE event_id = $1 AND ${SEAT_IS_TAKEABLE}
   ORDER BY seat_number`;

/** 空席の一覧を返す。公演がなければundefinedを返す。表示のためのもので、買えるかどうかの判定には使わない。 */
export async function listAvailableSeats(
  pool: pg.Pool,
  eventId: number,
): Promise<AvailableSeat[] | undefined> {
  const { rows } = await pool.query<AvailableSeat>(LIST_AVAILABLE_SEATS, [eventId]);
  if (rows.length > 0) return rows;
  const { rowCount } = await pool.query('SELECT 1 FROM events WHERE id = $1', [eventId]);
  return rowCount === 0 ? undefined : [];
}
