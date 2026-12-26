import { withTransaction } from '../db.ts';
import {
  assertEventExists,
  assertWithinLimit,
  createOrderWithoutKey,
  holdAvailableSeats,
  type Hold,
} from './common.ts';

/**
 * 【比較用】二重販売だけを防ぐ仮押さえ処理。
 * 枚数を数えてから席を取るまでの間に、同じ人の別の申し込みが割り込める。
 */
export const holdDoubleSaleProtected: Hold = (pool, request, holdSeconds) =>
  withTransaction(pool, async (client) => {
    await assertEventExists(client, request.eventId);
    await assertWithinLimit(client, request);
    const order = await createOrderWithoutKey(client, request, holdSeconds);
    await holdAvailableSeats(client, request, order.orderId);
    return { order, created: true };
  });
