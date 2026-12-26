import type pg from 'pg';

export const MAX_SEATS_PER_BUYER = 4;

export type PurchaseRequest = {
  eventId: number;
  buyerId: string;
  seatNumbers: number[];
};

export type Purchase = (pool: pg.Pool, request: PurchaseRequest) => Promise<{ orderId: string }>;

export type RejectionReason = 'event_not_found' | 'limit_exceeded' | 'seat_unavailable';

/** 購入を断るときに投げる。トランザクションはロールバックされる。 */
export class PurchaseRejected extends Error {
  readonly reason: RejectionReason;

  constructor(reason: RejectionReason) {
    super(reason);
    this.reason = reason;
  }
}

export async function assertEventExists(client: pg.PoolClient, eventId: number): Promise<void> {
  const { rowCount } = await client.query('SELECT 1 FROM events WHERE id = $1', [eventId]);
  if (rowCount === 0) throw new PurchaseRejected('event_not_found');
}

export async function assertWithinLimit(
  client: pg.PoolClient,
  { eventId, buyerId, seatNumbers }: PurchaseRequest,
): Promise<void> {
  const { rows } = await client.query<{ held: number }>(
    `SELECT count(*)::int AS held
       FROM seats
       JOIN orders ON orders.id = seats.order_id
      WHERE orders.event_id = $1 AND orders.buyer_id = $2`,
    [eventId, buyerId],
  );
  if (rows[0]!.held + seatNumbers.length > MAX_SEATS_PER_BUYER) {
    throw new PurchaseRejected('limit_exceeded');
  }
}

export async function createOrder(
  client: pg.PoolClient,
  { eventId, buyerId }: PurchaseRequest,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO orders (event_id, buyer_id, status) VALUES ($1, $2, 'confirmed') RETURNING id`,
    [eventId, buyerId],
  );
  return rows[0]!.id;
}

/**
 * 空席の確認と更新を1つのUPDATEで行う。1席でも取れなければ購入を断る。
 * 複数の席は、デッドロックを避けるため必ず席番号順に1席ずつ更新する。
 */
export async function takeAvailableSeats(
  client: pg.PoolClient,
  { eventId, seatNumbers }: PurchaseRequest,
  orderId: string,
): Promise<void> {
  for (const seatNumber of seatNumbers.toSorted((a, b) => a - b)) {
    const { rowCount } = await client.query(
      `UPDATE seats SET status = 'sold', order_id = $3
        WHERE event_id = $1 AND seat_number = $2 AND status = 'available'`,
      [eventId, seatNumber, orderId],
    );
    if (rowCount === 0) throw new PurchaseRejected('seat_unavailable');
  }
}
