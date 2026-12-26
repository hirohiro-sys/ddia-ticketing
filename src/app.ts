import { Hono } from 'hono';
import type pg from 'pg';
import { z } from 'zod';
import { MAX_SEATS_PER_BUYER, PurchaseRejected, type Purchase } from './purchase/common.ts';

const id = z.int32().positive();

const purchaseRequestSchema = z.object({
  eventId: id,
  buyerId: z.string().min(1).max(100),
  seatNumbers: z
    .array(id)
    .min(1)
    .max(MAX_SEATS_PER_BUYER)
    .refine((seats) => new Set(seats).size === seats.length, '同じ席が重複しています'),
});

export function createApp(pool: pg.Pool, purchase: Purchase): Hono {
  const app = new Hono();

  app.post('/purchases', async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const parsed = purchaseRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    try {
      return c.json(await purchase(pool, parsed.data), 201);
    } catch (error) {
      if (!(error instanceof PurchaseRejected)) throw error;
      return c.json({ error: error.reason }, error.reason === 'event_not_found' ? 404 : 409);
    }
  });

  app.onError((error, c) => {
    console.error(error);
    return c.json({ error: 'internal_error' }, 500);
  });

  return app;
}
