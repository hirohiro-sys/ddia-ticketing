import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { holdProtected } from '../src/hold/protected.ts';
import { releaseExpiredHolds } from '../src/release/release.ts';
import { expireHold, paidInTime, startTestApi, type TestApi } from './support.ts';

describe('outboxに残るイベント', () => {
  let api: TestApi;
  before(async () => {
    api = await startTestApi(holdProtected);
  });
  beforeEach(async () => {
    await api.reset();
    await api.pool.query('DELETE FROM outbox');
  });
  after(() => api.close());

  async function hold(buyerId: string, seatNumbers: number[]): Promise<string> {
    const { status, body } = await api.hold(buyerId, seatNumbers);
    assert.equal(status, 201);
    return body.orderId!;
  }

  /** 残っているイベントを、書き込んだ順に取り出して消す。 */
  async function takeMessages(): Promise<unknown[]> {
    const { rows } = await api.pool.query<{ type: string; key: string; payload: object }>(
      `WITH taken AS (DELETE FROM outbox RETURNING position, type, key, payload)
       SELECT type, key, payload FROM taken ORDER BY position`,
    );
    for (const { key } of rows) assert.equal(key, '1');
    return rows.map(({ type, payload }) => ({ type, ...payload }));
  }

  test('初期データは、総席数のイベントを残す', async () => {
    await api.reset();
    assert.deepEqual(await takeMessages(), [
      { type: 'seats_registered', eventId: 1, seatCount: 100 },
    ]);
  });

  test('仮押さえと購入確定を残す', async () => {
    const orderId = await hold('buyer-1', [21, 20]);
    await api.pay(orderId, new Date());

    assert.deepEqual(await takeMessages(), [
      { type: 'seats_taken', eventId: 1, orderId, seatNumbers: [20, 21] },
      { type: 'order_confirmed', eventId: 1, orderId, amount: 20000 },
    ]);
  });

  test('失敗した申し込みのイベントは残らない', async () => {
    await hold('buyer-1', [2]);
    await takeMessages();

    // 席1を取った後で席2が取れず、全体がロールバックされる
    assert.equal((await api.hold('buyer-2', [1, 2])).body.error, 'seat_unavailable');
    assert.equal((await api.hold('buyer-1', [3, 4, 5, 6])).body.error, 'limit_exceeded');
    assert.deepEqual(await takeMessages(), []);
  });

  test('イベントを書き込めなければ、仮押さえも取り消される', async () => {
    await api.pool.query('ALTER TABLE outbox ADD CONSTRAINT reject_all CHECK (false) NOT VALID');

    assert.equal((await api.hold('buyer-1', [1])).status, 500);

    const { rows } = await api.pool.query('SELECT status FROM seats WHERE seat_number = 1');
    assert.deepEqual(rows, [{ status: 'available' }]);
  });

  test('再送された申し込みと決済通知は、イベントを増やさない', async () => {
    const { body } = await api.hold('buyer-1', [1], 'same-key');
    await api.hold('buyer-1', [1], 'same-key');
    const paidAt = new Date();
    await api.pay(body.orderId!, paidAt, 'same-id');
    await api.pay(body.orderId!, paidAt, 'same-id');
    // 確定済みの注文への二重払いは、返金扱いになるだけで席も売上も変わらない
    await api.pay(body.orderId!, paidAt);

    assert.equal((await takeMessages()).length, 2);
  });

  test('解放した席を、注文ごとに残す', async () => {
    const first = await hold('buyer-1', [1, 2]);
    const second = await hold('buyer-2', [3]);
    await takeMessages();
    await expireHold(api.pool, first);
    await expireHold(api.pool, second);

    await releaseExpiredHolds(api.pool, 100);

    assert.deepEqual(await takeMessages(), [
      { type: 'seats_released', eventId: 1, orderId: first, seatNumbers: [1, 2] },
      { type: 'seats_released', eventId: 1, orderId: second, seatNumbers: [3] },
    ]);
  });

  test('期限後の支払いで返金扱いになったら、席が空いたことを残す', async () => {
    const orderId = await hold('buyer-1', [1]);
    await takeMessages();
    await expireHold(api.pool, orderId);

    await api.pay(orderId, new Date());

    assert.deepEqual(await takeMessages(), [
      { type: 'seats_released', eventId: 1, orderId, seatNumbers: [1] },
    ]);
  });

  test('期限切れの席を引き継いだら、「空いた」の後に「埋まった」を残す', async () => {
    const first = await hold('buyer-1', [1, 2]);
    await takeMessages();
    await expireHold(api.pool, first);

    const second = await hold('buyer-2', [2, 3]);

    assert.deepEqual(await takeMessages(), [
      { type: 'seats_released', eventId: 1, orderId: first, seatNumbers: [2] },
      { type: 'seats_taken', eventId: 1, orderId: second, seatNumbers: [2, 3] },
    ]);
  });

  test('猶予が終わった後の確定は、取り直した席だけを「埋まった」と残す', async () => {
    // 席1は解放済み、席2は別の人の期限切れの仮押さえ、席3は自分の期限切れの仮押さえ
    const orderId = await hold('buyer-1', [1, 2, 3]);
    await expireHold(api.pool, orderId);
    const other = await hold('buyer-2', [2]);
    await expireHold(api.pool, other);
    await api.pool.query(
      `UPDATE seats SET status = 'available', order_id = NULL, hold_expires_at = NULL
        WHERE seat_number = 1`,
    );
    await takeMessages();

    assert.equal((await api.pay(orderId, paidInTime())).body.result, 'confirmed');

    const messages = (await takeMessages()) as { type: string; seatNumbers?: number[] }[];
    messages[1]!.seatNumbers!.sort();
    assert.deepEqual(messages, [
      { type: 'seats_released', eventId: 1, orderId: other, seatNumbers: [2] },
      { type: 'seats_taken', eventId: 1, orderId, seatNumbers: [1, 2] },
      { type: 'order_confirmed', eventId: 1, orderId, amount: 36000 },
    ]);
  });
});
