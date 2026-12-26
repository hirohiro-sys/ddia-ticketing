import type pg from 'pg';
import { withTransaction } from '../db.ts';
import {
  assertEventExists,
  assertWithinLimit,
  createOrder,
  takeAvailableSeats,
  type Purchase,
  type PurchaseRequest,
} from './common.ts';

/** 同じ人が同じ公演に出した購入を、1件ずつ順番に処理させる。 */
async function lockEventBuyer(
  client: pg.PoolClient,
  { eventId, buyerId }: PurchaseRequest,
): Promise<void> {
  await client.query(
    'INSERT INTO event_buyers (event_id, buyer_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [eventId, buyerId],
  );
  await client.query(
    'SELECT 1 FROM event_buyers WHERE event_id = $1 AND buyer_id = $2 FOR UPDATE',
    [eventId, buyerId],
  );
}

/**
 * 二重販売と枚数制限破りの両方を防ぐ購入処理。
 *
 * ロックは必ず「購入者×公演 → 席（席番号順）」の順に取る。
 * 分離レベルはREAD COMMITTEDが前提。ロックを待った後の枚数の集計に、
 * 先に終わった購入の結果が見える必要があるため。
 */
export const purchaseProtected: Purchase = (pool, request) =>
  withTransaction(pool, async (client) => {
    await assertEventExists(client, request.eventId);
    await lockEventBuyer(client, request);
    await assertWithinLimit(client, request);
    const orderId = await createOrder(client, request);
    await takeAvailableSeats(client, request, orderId);
    return { orderId };
  });
