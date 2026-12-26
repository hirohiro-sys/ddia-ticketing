import { withTransaction } from '../db.ts';
import {
  assertEventExists,
  assertWithinLimit,
  createOrder,
  PurchaseRejected,
  type Purchase,
} from './common.ts';

/**
 * 【比較用】同時申し込みへの対策がない購入処理。
 * 空席の確認と更新の間に、ほかの購入が割り込める。
 */
export const purchaseUnprotected: Purchase = (pool, request) =>
  withTransaction(pool, async (client) => {
    const { eventId, seatNumbers } = request;
    await assertEventExists(client, eventId);
    await assertWithinLimit(client, request);

    const { rowCount } = await client.query(
      `SELECT 1 FROM seats
        WHERE event_id = $1 AND seat_number = ANY($2) AND status = 'available'`,
      [eventId, seatNumbers],
    );
    if (rowCount !== seatNumbers.length) throw new PurchaseRejected('seat_unavailable');

    const orderId = await createOrder(client, request);
    await client.query(
      `UPDATE seats SET status = 'sold', order_id = $3
        WHERE event_id = $1 AND seat_number = ANY($2)`,
      [eventId, seatNumbers, orderId],
    );
    return { orderId };
  });
