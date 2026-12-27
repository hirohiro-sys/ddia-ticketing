import type pg from 'pg';
import { recordTakenSeats, type TakenSeat } from '../outbox/record.ts';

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
  /** 支払いの期限。席は、この後も猶予が終わるまで確保している。 */
  paymentDueAt: Date;
};

/** createdがfalseなら、再送と判断して最初の注文を返している。 */
export type HoldResult = { order: Order; created: boolean };

export type HoldDuration = {
  /** 仮押さえから支払いの期限まで（秒） */
  paymentSeconds: number;
  /** 支払いの期限から席を空けるまで（秒）。遅れて届く決済通知を待つ。 */
  graceSeconds: number;
};

/** 席を仮押さえする処理。 */
export type Hold = (
  pool: pg.Pool,
  request: HoldRequest,
  duration: HoldDuration,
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
 * 仮押さえできる席の条件。解放プロセスが止まっていても、猶予が終わった席は取れる。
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

/** 購入済みの席と仮押さえ中の席を数える。猶予中は数え、猶予が終われば数えない。 */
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
  { paymentSeconds, graceSeconds }: HoldDuration,
  requestKey: string | null,
): Promise<Order | undefined> {
  const { rows } = await client.query<Order>(
    `INSERT INTO orders (event_id, buyer_id, seat_numbers, request_key, status,
                         payment_due_at, hold_expires_at)
     SELECT $1, $2, $3, $4, 'held',
            held_at + make_interval(secs => $5), held_at + make_interval(secs => $5 + $6)
       FROM clock_timestamp() AS held_at
     ON CONFLICT (request_key) DO NOTHING
     RETURNING id AS "orderId", status, payment_due_at AS "paymentDueAt"`,
    [eventId, buyerId, sortSeats(seatNumbers), requestKey, paymentSeconds, graceSeconds],
  );
  return rows[0];
}

/** 要求キーを使わずに注文を作る。比較用の処理だけが使う。 */
export async function createOrderWithoutKey(
  client: pg.PoolClient,
  request: HoldRequest,
  duration: HoldDuration,
): Promise<Order> {
  // キーがNULLなら一意制約に当たらないので、必ず作られる
  return (await createOrder(client, request, duration, null))!;
}

/**
 * 空席の確認と更新を1つのUPDATEで行う。1席でも取れなければ申し込みを断る。
 * 複数の席は、デッドロックを避けるため必ず席番号順に1席ずつ更新する。
 * 席が埋まったことと、猶予が終わった席を引き継いだことは、イベントとして残す。
 */
export async function holdAvailableSeats(
  client: pg.PoolClient,
  { eventId, seatNumbers }: HoldRequest,
  orderId: string,
): Promise<void> {
  const takenSeats: TakenSeat[] = [];
  for (const seatNumber of sortSeats(seatNumbers)) {
    const { rows } = await client.query<TakenSeat>(
      `UPDATE seats SET status = 'held', order_id = orders.id, hold_expires_at = orders.hold_expires_at
         FROM orders
        WHERE orders.id = $3
          AND seats.event_id = $1 AND seats.seat_number = $2 AND ${SEAT_IS_TAKEABLE}
        RETURNING seats.seat_number AS "seatNumber", old.order_id AS "previousOrderId"`,
      [eventId, seatNumber, orderId],
    );
    if (!rows[0]) throw new HoldRejected('seat_unavailable');
    takenSeats.push(rows[0]);
  }
  await recordTakenSeats(client, eventId, orderId, takenSeats);
}

export function sortSeats(seatNumbers: number[]): number[] {
  return seatNumbers.toSorted((a, b) => a - b);
}
