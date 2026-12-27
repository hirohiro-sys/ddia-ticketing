import { Hono } from 'hono';
import type pg from 'pg';
import { z } from 'zod';
import { HoldRejected, MAX_SEATS_PER_BUYER, type Hold, type HoldDuration } from './hold/common.ts';
import { PaymentRejected, type ApplyPayment } from './payment/common.ts';
import { listAvailableSeats } from './seats/available.ts';

const id = z.int32().positive();

const holdRequestSchema = z.object({
  requestKey: z.string().min(1).max(100),
  eventId: id,
  buyerId: z.string().min(1).max(100),
  seatNumbers: z
    .array(id)
    .min(1)
    .max(MAX_SEATS_PER_BUYER)
    .refine((seats) => new Set(seats).size === seats.length, '同じ席が重複しています'),
});

const paymentNotificationSchema = z.object({
  notificationId: z.string().min(1).max(100),
  orderId: z.string().regex(/^[0-9]{1,18}$/),
  paidAt: z.iso.datetime({ offset: true }),
});

export type AppOptions = {
  /** 読み取り用DB。古い内容が返るので、空席表示だけに使う。 */
  replicaPool: pg.Pool;
  hold: Hold;
  holdDuration: HoldDuration;
  applyPayment: ApplyPayment;
  /** DB接続を待つ処理がこの数に達していたら、新しい申し込みを断る。省略すると断らない。 */
  maxWaiting?: number;
};

export function createApp(
  pool: pg.Pool,
  { replicaPool, hold, holdDuration, applyPayment, maxWaiting = Infinity }: AppOptions,
): Hono {
  const app = new Hono();

  // 売れた席が、しばらく空席に見えることがある。買えるかどうかは、仮押さえのときに主DBで判定する
  app.get('/events/:eventId/seats', async (c) => {
    const eventId = z.coerce.number().pipe(id).safeParse(c.req.param('eventId'));
    if (!eventId.success) {
      return c.json({ error: 'invalid_request', issues: eventId.error.issues }, 400);
    }
    const seats = await listAvailableSeats(replicaPool, eventId.data);
    return seats ? c.json({ seats }) : c.json({ error: 'event_not_found' }, 404);
  });

  app.post('/holds', async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const parsed = holdRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }
    // ここからholdがDB接続の列に並ぶまで、ほかの処理は割り込まないので、上限を超えて並ぶことはない
    if (pool.waitingCount >= maxWaiting) {
      c.header('Retry-After', '1');
      return c.json({ error: 'busy' }, 503);
    }

    try {
      const { order, created } = await hold(pool, parsed.data, holdDuration);
      return c.json(order, created ? 201 : 200);
    } catch (error) {
      if (!(error instanceof HoldRejected)) throw error;
      return c.json({ error: error.reason }, error.reason === 'event_not_found' ? 404 : 409);
    }
  });

  // 席を取った人の支払いを落とさないよう、混雑していても断らない。
  // 返金扱いも「通知を受け取れた」ことに変わりはないので、200を返す
  app.post('/payment-notifications', async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const parsed = paymentNotificationSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    try {
      return c.json({ result: await applyPayment(pool, parsed.data) });
    } catch (error) {
      if (!(error instanceof PaymentRejected)) throw error;
      return c.json({ error: error.reason }, error.reason === 'order_not_found' ? 404 : 409);
    }
  });

  app.onError((error, c) => {
    console.error(error);
    return c.json({ error: 'internal_error' }, 500);
  });

  return app;
}
