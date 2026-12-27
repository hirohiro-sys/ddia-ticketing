import type pg from 'pg';
import { withTransaction } from '../db.ts';
import { lockEventBuyer } from '../event-buyer-lock.ts';
import { MAX_SEATS_PER_BUYER, SEAT_IS_TAKEABLE } from '../hold/common.ts';
import { recordMessage, recordTakenSeats, type TakenSeat } from '../outbox/record.ts';
import {
  PaymentRejected,
  type ApplyPayment,
  type PaymentNotification,
  type PaymentResult,
} from './common.ts';

type OrderToPay = { eventId: number; buyerId: string; seatNumbers: number[] };

async function findOrder(client: pg.PoolClient, orderId: string): Promise<OrderToPay> {
  const { rows } = await client.query<OrderToPay>(
    `SELECT event_id AS "eventId", buyer_id AS "buyerId", seat_numbers AS "seatNumbers"
       FROM orders WHERE id = $1`,
    [orderId],
  );
  if (!rows[0]) throw new PaymentRejected('order_not_found');
  return rows[0];
}

/** 同じIDの通知を処理済みなら、そのときの結果を返す。中身が違えば断る。 */
async function findResult(
  client: pg.PoolClient,
  { notificationId, orderId, paidAt }: PaymentNotification,
): Promise<PaymentResult | undefined> {
  const { rows } = await client.query<{ result: PaymentResult; isSameNotification: boolean }>(
    `SELECT result, (order_id = $2 AND paid_at = $3) AS "isSameNotification"
       FROM payment_notifications WHERE id = $1`,
    [notificationId, orderId, paidAt],
  );
  if (rows[0] && !rows[0].isSameNotification) throw new PaymentRejected('notification_id_reused');
  return rows[0]?.result;
}

/** 席を席番号順にロックする。この後は、ほかの処理が席の状態を変えられない。 */
async function lockSeats(
  client: pg.PoolClient,
  { eventId, seatNumbers }: OrderToPay,
): Promise<void> {
  await client.query(
    `SELECT 1 FROM seats
      WHERE event_id = $1 AND seat_number = ANY($2)
      ORDER BY seat_number
        FOR UPDATE`,
    [eventId, seatNumbers],
  );
}

/**
 * 支払いを受け入れて、席を購入済みにできるか。
 * 猶予が終わった後でも、席がすべて空いていて、4枚を超えなければ受け入れる。
 */
async function canConfirm(
  client: pg.PoolClient,
  { orderId, paidAt }: PaymentNotification,
): Promise<boolean> {
  const { rows } = await client.query<{ canConfirm: boolean }>(
    `SELECT orders.status = 'held'
        AND $2::timestamptz <= orders.payment_due_at
        AND NOT EXISTS (
          SELECT 1 FROM seats
           WHERE seats.event_id = orders.event_id
             AND seats.seat_number = ANY(orders.seat_numbers)
             AND seats.order_id IS DISTINCT FROM orders.id
             AND NOT ${SEAT_IS_TAKEABLE}
        )
        AND cardinality(orders.seat_numbers) + (
          SELECT count(*) FROM seats JOIN orders AS others ON others.id = seats.order_id
           WHERE others.event_id = orders.event_id
             AND others.buyer_id = orders.buyer_id
             AND others.id <> orders.id
             AND NOT ${SEAT_IS_TAKEABLE}
        ) <= $3 AS "canConfirm"
       FROM orders WHERE orders.id = $1`,
    [orderId, paidAt, MAX_SEATS_PER_BUYER],
  );
  return rows[0]!.canConfirm;
}

async function confirmOrder(
  client: pg.PoolClient,
  orderId: string,
  { eventId, seatNumbers }: OrderToPay,
): Promise<void> {
  await client.query(`UPDATE orders SET status = 'confirmed' WHERE id = $1`, [orderId]);
  const { rows } = await client.query<TakenSeat & { price: number }>(
    `UPDATE seats SET status = 'sold', order_id = $3, hold_expires_at = NULL
      WHERE event_id = $1 AND seat_number = ANY($2)
      RETURNING seat_number AS "seatNumber", old.order_id AS "previousOrderId", price`,
    [eventId, seatNumbers, orderId],
  );
  // 猶予が終わった後の確定では、いったん空いた席や、別の注文の席を取り直していることがある
  await recordTakenSeats(client, eventId, orderId, rows);
  const amount = rows.reduce((sum, { price }) => sum + price, 0);
  await recordMessage(client, { type: 'order_confirmed', payload: { eventId, orderId, amount } });
}

/**
 * 返金扱いにする。仮押さえが残っていれば、席をすぐに空ける。
 * 確定済みの注文に二重の支払いが届いた場合は、注文も席も変えない。
 */
async function refundOrder(
  client: pg.PoolClient,
  orderId: string,
  { eventId }: OrderToPay,
): Promise<void> {
  await client.query(
    `UPDATE orders SET status = 'refunded' WHERE id = $1 AND status = 'held'`,
    [orderId],
  );
  const { rows } = await client.query<{ seatNumber: number }>(
    `UPDATE seats SET status = 'available', order_id = NULL, hold_expires_at = NULL
      WHERE order_id = $1 AND status = 'held'
      RETURNING seat_number AS "seatNumber"`,
    [orderId],
  );
  if (rows.length === 0) return;
  const seatNumbers = rows.map(({ seatNumber }) => seatNumber);
  await recordMessage(client, {
    type: 'seats_released',
    payload: { eventId, orderId, seatNumbers },
  });
}

/**
 * 決済通知を処理する。何度届いても、結果は1回分になる。
 *
 * ロックは仮押さえと同じく「購入者×公演 → 席（席番号順）」の順に取る。
 * 購入者のロックには、同じ注文への通知を1件ずつ処理する役割と、
 * 枚数を数えている間に同じ人が別の席を取るのを防ぐ役割がある。
 */
export const applyPayment: ApplyPayment = (pool, notification) =>
  withTransaction(pool, async (client) => {
    const { notificationId, orderId, paidAt } = notification;
    const order = await findOrder(client, orderId);
    await lockEventBuyer(client, order);

    const previousResult = await findResult(client, notification);
    if (previousResult) return previousResult;

    await lockSeats(client, order);
    const result = (await canConfirm(client, notification)) ? 'confirmed' : 'refunded';
    if (result === 'confirmed') await confirmOrder(client, orderId, order);
    else await refundOrder(client, orderId, order);

    const { rowCount } = await client.query(
      `INSERT INTO payment_notifications (id, order_id, paid_at, result)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [notificationId, orderId, paidAt, result],
    );
    // 同じ注文への再送は上で見つかる。ここで重なるのは、別の人か別の公演の注文への通知だけ
    if (rowCount === 0) throw new PaymentRejected('notification_id_reused');
    return result;
  });
