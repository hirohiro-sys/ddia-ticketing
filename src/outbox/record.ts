import type pg from 'pg';
import type { Change } from './message.ts';

/**
 * イベントをoutboxに書き込む。席や注文の変更と同じトランザクションで呼ぶこと。
 * 席の変更は、席をロックした後に書き込むこと。同じ席のイベントのpositionが、
 * 変更した順番どおりに並ぶようにするため。
 */
export async function recordMessage(
  client: pg.PoolClient,
  { type, payload }: Change,
): Promise<void> {
  await client.query('INSERT INTO outbox (type, key, payload) VALUES ($1, $2, $3)', [
    type,
    payload.eventId,
    payload,
  ]);
}

/** previousOrderIdは、直前にその席を持っていた注文。空席だったならNULL。 */
export type TakenSeat = { seatNumber: number; previousOrderId: string | null };

/**
 * 注文が席を取ったことを書き込む。猶予が終わった席を別の注文から引き継いだときは、
 * 先に「空いた」を書き込む。もともと自分の席だったものは、変化がないので書かない。
 */
export async function recordTakenSeats(
  client: pg.PoolClient,
  eventId: number,
  orderId: string,
  seats: TakenSeat[],
): Promise<void> {
  const taken = seats.filter(({ previousOrderId }) => previousOrderId !== orderId);
  if (taken.length === 0) return;

  for (const [previousOrderId, released] of Map.groupBy(taken, (seat) => seat.previousOrderId)) {
    if (previousOrderId === null) continue;
    await recordMessage(client, {
      type: 'seats_released',
      payload: { eventId, orderId: previousOrderId, seatNumbers: toSeatNumbers(released) },
    });
  }
  await recordMessage(client, {
    type: 'seats_taken',
    payload: { eventId, orderId, seatNumbers: toSeatNumbers(taken) },
  });
}

function toSeatNumbers(seats: TakenSeat[]): number[] {
  return seats.map(({ seatNumber }) => seatNumber);
}
