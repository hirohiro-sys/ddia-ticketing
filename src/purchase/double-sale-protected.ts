import { withTransaction } from '../db.ts';
import {
  assertEventExists,
  assertWithinLimit,
  createOrder,
  takeAvailableSeats,
  type Purchase,
} from './common.ts';

/**
 * 【比較用】二重販売だけを防ぐ購入処理。
 * 枚数を数えてから席を取るまでの間に、同じ人の別の購入が割り込める。
 */
export const purchaseDoubleSaleProtected: Purchase = (pool, request) =>
  withTransaction(pool, async (client) => {
    await assertEventExists(client, request.eventId);
    await assertWithinLimit(client, request);
    const orderId = await createOrder(client, request);
    await takeAvailableSeats(client, request, orderId);
    return { orderId };
  });
