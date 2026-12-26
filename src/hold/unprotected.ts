import { withTransaction } from '../db.ts';
import {
  assertEventExists,
  assertWithinLimit,
  createOrderWithoutKey,
  HoldRejected,
  SEAT_IS_TAKEABLE,
  type Hold,
} from './common.ts';

/**
 * 【比較用】同時申し込みへの対策がない仮押さえ処理。
 * 空席の確認と更新の間に、ほかの申し込みが割り込める。
 */
export const holdUnprotected: Hold = (pool, request, holdSeconds) =>
  withTransaction(pool, async (client) => {
    const { eventId, seatNumbers } = request;
    await assertEventExists(client, eventId);
    await assertWithinLimit(client, request);

    const { rowCount } = await client.query(
      `SELECT 1 FROM seats
        WHERE event_id = $1 AND seat_number = ANY($2) AND ${SEAT_IS_TAKEABLE}`,
      [eventId, seatNumbers],
    );
    if (rowCount !== seatNumbers.length) throw new HoldRejected('seat_unavailable');

    const order = await createOrderWithoutKey(client, request, holdSeconds);
    await client.query(
      `UPDATE seats SET status = 'held', order_id = $3, hold_expires_at = $4
        WHERE event_id = $1 AND seat_number = ANY($2)`,
      [eventId, seatNumbers, order.orderId, order.expiresAt],
    );
    return { order, created: true };
  });
