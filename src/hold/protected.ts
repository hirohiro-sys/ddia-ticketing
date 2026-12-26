import type pg from 'pg';
import { withTransaction } from '../db.ts';
import { lockEventBuyer } from '../event-buyer-lock.ts';
import {
  assertEventExists,
  assertWithinLimit,
  createOrder,
  holdAvailableSeats,
  HoldRejected,
  sortSeats,
  type Hold,
  type HoldRequest,
  type Order,
} from './common.ts';

/** 同じ要求キーの注文を探す。申し込みの中身が違えば断る。 */
async function findOrderByRequestKey(
  client: pg.PoolClient,
  { requestKey, eventId, buyerId, seatNumbers }: HoldRequest,
): Promise<Order | undefined> {
  const { rows } = await client.query<Order & { isSameRequest: boolean }>(
    `SELECT id AS "orderId", status, payment_due_at AS "paymentDueAt",
            (event_id = $2 AND buyer_id = $3 AND seat_numbers = $4) AS "isSameRequest"
       FROM orders
      WHERE request_key = $1`,
    [requestKey, eventId, buyerId, sortSeats(seatNumbers)],
  );
  if (!rows[0]) return undefined;
  const { isSameRequest, ...order } = rows[0];
  if (!isSameRequest) throw new HoldRejected('request_key_reused');
  return order;
}

/**
 * 二重販売と枚数制限破りを防ぎ、再送には最初の注文を返す仮押さえ処理。
 * 断った申し込みは要求キーごとロールバックされるので、同じキーでもう一度試せる。
 *
 * ロックは必ず「購入者×公演 → 席（席番号順）」の順に取る。
 * 分離レベルはREAD COMMITTEDが前提。ロックを待った後の検索と集計に、
 * 先に終わった申し込みの結果が見える必要があるため。
 */
export const holdProtected: Hold = (pool, request, duration) =>
  withTransaction(pool, async (client) => {
    await assertEventExists(client, request.eventId);
    await lockEventBuyer(client, request);

    const existing = await findOrderByRequestKey(client, request);
    if (existing) return { order: existing, created: false };

    await assertWithinLimit(client, request);
    const order = await createOrder(client, request, duration, request.requestKey);
    // 同じ人の再送は上で見つかる。ここで重なるのは、別の人か別の公演の申し込みだけ
    if (!order) throw new HoldRejected('request_key_reused');
    await holdAvailableSeats(client, request, order.orderId);
    return { order, created: true };
  });
