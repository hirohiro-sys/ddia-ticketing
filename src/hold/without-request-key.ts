import { withTransaction } from '../db.ts';
import { lockEventBuyer } from '../event-buyer-lock.ts';
import {
  assertEventExists,
  assertWithinLimit,
  createOrderWithoutKey,
  holdAvailableSeats,
  type Hold,
} from './common.ts';

/**
 * 【比較用】二重販売と枚数制限破りは防ぐが、再送を見分けない仮押さえ処理。
 * 同じ申し込みが2回届くと、別々の申し込みとして扱う。
 */
export const holdWithoutRequestKey: Hold = (pool, request, holdSeconds) =>
  withTransaction(pool, async (client) => {
    await assertEventExists(client, request.eventId);
    await lockEventBuyer(client, request);
    await assertWithinLimit(client, request);
    const order = await createOrderWithoutKey(client, request, holdSeconds);
    await holdAvailableSeats(client, request, order.orderId);
    return { order, created: true };
  });
