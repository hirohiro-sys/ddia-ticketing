import { withTransaction } from '../db.ts';
import { PaymentRejected, type ApplyPayment } from './common.ts';

/**
 * 【比較用】同時実行への対策がない決済処理。支払いの期限や通知の再送も見ない。
 * 席の確認と更新の間に、解放プロセスが割り込める。
 */
export const applyPaymentUnprotected: ApplyPayment = (pool, { orderId }) =>
  withTransaction(pool, async (client) => {
    const { rows } = await client.query<{ total: number; held: number }>(
      `SELECT cardinality(seat_numbers) AS total,
              (SELECT count(*)::int FROM seats
                WHERE order_id = orders.id AND status = 'held') AS held
         FROM orders WHERE id = $1`,
      [orderId],
    );
    if (!rows[0]) throw new PaymentRejected('order_not_found');

    if (rows[0].held !== rows[0].total) {
      await client.query(`UPDATE orders SET status = 'refunded' WHERE id = $1`, [orderId]);
      return 'refunded';
    }

    await client.query(`UPDATE orders SET status = 'confirmed' WHERE id = $1`, [orderId]);
    await client.query(
      `UPDATE seats SET status = 'sold', order_id = orders.id, hold_expires_at = NULL
         FROM orders
        WHERE orders.id = $1
          AND seats.event_id = orders.event_id AND seat_number = ANY(orders.seat_numbers)`,
      [orderId],
    );
    return 'confirmed';
  });
