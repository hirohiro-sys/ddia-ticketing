import { Hono } from 'hono';
import type pg from 'pg';
import { z } from 'zod';
import { HoldRejected, MAX_SEATS_PER_BUYER, type Hold, type HoldDuration } from './hold/common.ts';
import { PaymentRejected, type ApplyPayment } from './payment/common.ts';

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
  hold: Hold;
  holdDuration: HoldDuration;
  applyPayment: ApplyPayment;
};

export function createApp(pool: pg.Pool, { hold, holdDuration, applyPayment }: AppOptions): Hono {
  const app = new Hono();

  app.post('/holds', async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const parsed = holdRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    try {
      const { order, created } = await hold(pool, parsed.data, holdDuration);
      return c.json(order, created ? 201 : 200);
    } catch (error) {
      if (!(error instanceof HoldRejected)) throw error;
      return c.json({ error: error.reason }, error.reason === 'event_not_found' ? 404 : 409);
    }
  });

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
