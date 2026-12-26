import type pg from 'pg';

export const MAX_SEATS_PER_BUYER = 4;

export type HoldRequest = {
  /** 申し込みごとに一意のキー。同じキーの申し込みは再送とみなす。 */
  requestKey: string;
  eventId: number;
  buyerId: string;
  seatNumbers: number[];
};

export type Order = {
  orderId: string;
  status: string;
  expiresAt: Date;
};

/** createdがfalseなら、再送と判断して最初の注文を返している。 */
export type HoldResult = { order: Order; created: boolean };

/** 席を仮押さえする処理。期限はholdSeconds秒後になる。 */
export type Hold = (
  pool: pg.Pool,
  request: HoldRequest,
  holdSeconds: number,
) => Promise<HoldResult>;

export type RejectionReason =
  | 'event_not_found'
  | 'limit_exceeded'
  | 'seat_unavailable'
  | 'request_key_reused';

/** 仮押さえを断るときに投げる。トランザクションはロールバックされる。 */
export class HoldRejected extends Error {
  readonly reason: RejectionReason;

  constructor(reason: RejectionReason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * 仮押さえできる席の条件。解放プロセスが止まっていても、期限切れの席は取れる。
 *
 * now()はトランザクションの開始時刻で止まるため、ロック待ちの間に期限が過ぎても
 * 気づけない。実際の時刻を返すclock_timestamp()で判定する。
 */
export const SEAT_IS_TAKEABLE = `(
  seats.status = 'available'
  OR (seats.status = 'held' AND seats.hold_expires_at <= clock_timestamp())
)`;

export async function assertEventExists(client: pg.PoolClient, eventId: number): Promise<void> {
  const { rowCount } = await client.query('SELECT 1 FROM events WHERE id = $1', [eventId]);
  if (rowCount === 0) throw new HoldRejected('event_not_found');
}

/** 購入済みの席と期限内の仮押さえを数える。期限切れの仮押さえは数えない。 */
export async function assertWithinLimit(
  client: pg.PoolClient,
  { eventId, buyerId, seatNumbers }: HoldRequest,
): Promise<void> {
  const { rows } = await client.query<{ held: number }>(
    `SELECT count(*)::int AS held
       FROM seats
       JOIN orders ON orders.id = seats.order_id
      WHERE orders.event_id = $1 AND orders.buyer_id = $2 AND NOT ${SEAT_IS_TAKEABLE}`,
    [eventId, buyerId],
  );
  if (rows[0]!.held + seatNumbers.length > MAX_SEATS_PER_BUYER) {
    throw new HoldRejected('limit_exceeded');
  }
}

/** 注文を作る。同じ要求キーの注文がすでにあれば、作らずにundefinedを返す。 */
export async function createOrder(
  client: pg.PoolClient,
  { eventId, buyerId, seatNumbers }: HoldRequest,
  holdSeconds: number,
  requestKey: string | null,
): Promise<Order | undefined> {
  const { rows } = await client.query<Order>(
    `INSERT INTO orders (event_id, buyer_id, seat_numbers, request_key, status, expires_at)
     VALUES ($1, $2, $3, $4, 'held', clock_timestamp() + make_interval(secs => $5))
     ON CONFLICT (request_key) DO NOTHING
     RETURNING id AS "orderId", status, expires_at AS "expiresAt"`,
    [eventId, buyerId, sortSeats(seatNumbers), requestKey, holdSeconds],
  );
  return rows[0];
}

/** 要求キーを使わずに注文を作る。比較用の処理だけが使う。 */
export async function createOrderWithoutKey(
  client: pg.PoolClient,
  request: HoldRequest,
  holdSeconds: number,
): Promise<Order> {
  // キーがNULLなら一意制約に当たらないので、必ず作られる
  return (await createOrder(client, request, holdSeconds, null))!;
}

/**
 * 空席の確認と更新を1つのUPDATEで行う。1席でも取れなければ申し込みを断る。
 * 複数の席は、デッドロックを避けるため必ず席番号順に1席ずつ更新する。
 */
export async function holdAvailableSeats(
  client: pg.PoolClient,
  { eventId, seatNumbers }: HoldRequest,
  orderId: string,
): Promise<void> {
  for (const seatNumber of sortSeats(seatNumbers)) {
    const { rowCount } = await client.query(
      `UPDATE seats SET status = 'held', order_id = orders.id, hold_expires_at = orders.expires_at
         FROM orders
        WHERE orders.id = $3
          AND seats.event_id = $1 AND seats.seat_number = $2 AND ${SEAT_IS_TAKEABLE}`,
      [eventId, seatNumber, orderId],
    );
    if (rowCount === 0) throw new HoldRejected('seat_unavailable');
  }
}

export function sortSeats(seatNumbers: number[]): number[] {
  return seatNumbers.toSorted((a, b) => a - b);
}
