import type pg from 'pg';
import { withTransaction } from '../db.ts';
import type { Message } from '../outbox/message.ts';

/** イベントを1件、ビューに反映する。 */
export type ApplyMessage = (pool: pg.Pool, message: Message) => Promise<void>;

/** イベント1件で、空席数と売上がいくつ変わるか。 */
function toDelta({ type, payload }: Message): { availableSeats: number; sales: number } {
  switch (type) {
    case 'seats_registered':
      return { availableSeats: payload.seatCount, sales: 0 };
    case 'seats_taken':
      return { availableSeats: -payload.seatNumbers.length, sales: 0 };
    case 'seats_released':
      return { availableSeats: payload.seatNumbers.length, sales: 0 };
    case 'order_confirmed':
      return { availableSeats: 0, sales: payload.amount };
  }
}

export async function updateViews(client: pg.PoolClient, message: Message): Promise<void> {
  const { eventId } = message.payload;
  const { availableSeats, sales } = toDelta(message);
  await client.query(
    `INSERT INTO available_seat_counts AS view (event_id, available_seats) VALUES ($1, $2)
     ON CONFLICT (event_id)
     DO UPDATE SET available_seats = view.available_seats + excluded.available_seats`,
    [eventId, availableSeats],
  );
  await client.query(
    `INSERT INTO sales_totals AS view (event_id, amount) VALUES ($1, $2)
     ON CONFLICT (event_id) DO UPDATE SET amount = view.amount + excluded.amount`,
    [eventId, sales],
  );
}

/**
 * イベントをビューに反映する。同じイベントが何度届いても、反映は1回分になる。
 * 処理済みの記録とビューの更新は、必ず同じトランザクションで行う。
 */
export const applyMessage: ApplyMessage = (pool, message) =>
  withTransaction(pool, async (client) => {
    const { rowCount } = await client.query(
      'INSERT INTO processed_messages (message_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [message.messageId],
    );
    if (rowCount === 0) return;
    await updateViews(client, message);
  });
