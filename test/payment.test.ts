import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { holdProtected } from '../src/hold/protected.ts';
import { releaseExpiredHolds } from '../src/release/release.ts';
import {
  countStatus,
  countTakenSeats,
  expireHold,
  getOrderStatus,
  getSeat,
  paidInTime,
  startGracePeriod,
  startTestApi,
  type TestApi,
} from './support.ts';

const CONFIRMED = { status: 200, body: { result: 'confirmed' } };
const REFUNDED = { status: 200, body: { result: 'refunded' } };

describe('決済通知', () => {
  let api: TestApi;
  before(async () => {
    api = await startTestApi(holdProtected);
  });
  beforeEach(() => api.reset());
  after(() => api.close());

  async function hold(buyerId: string, seatNumbers: number[]): Promise<string> {
    const { status, body } = await api.hold(buyerId, seatNumbers);
    assert.equal(status, 201);
    return body.orderId!;
  }

  test('期限内に支払いが完了すれば、席が購入済みになる', async () => {
    const orderId = await hold('buyer-1', [1, 2]);

    assert.deepEqual(await api.pay(orderId, new Date()), CONFIRMED);

    assert.equal(await getOrderStatus(api.pool, orderId), 'confirmed');
    assert.deepEqual(await getSeat(api.pool, 1), { status: 'sold', orderId });
    assert.deepEqual(await getSeat(api.pool, 2), { status: 'sold', orderId });
    assert.equal((await api.hold('buyer-2', [1])).body.error, 'seat_unavailable');
  });

  test('購入済みの席は、解放プロセスが空席に戻さない', async () => {
    const orderId = await hold('buyer-1', [1]);
    await expireHold(api.pool, orderId);
    assert.deepEqual(await api.pay(orderId, paidInTime()), CONFIRMED);

    assert.equal(await releaseExpiredHolds(api.pool, 100), 0);
    assert.equal((await getSeat(api.pool, 1)).status, 'sold');
  });

  test('同じ通知を10回送っても、購入確定は1回（同時に送る場合）', async () => {
    const orderId = await hold('buyer-1', [1]);
    const paidAt = new Date();

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => api.pay(orderId, paidAt, 'same-id')),
    );

    for (const response of responses) assert.deepEqual(response, CONFIRMED);
    const { rows } = await api.pool.query('SELECT order_id, result FROM payment_notifications');
    assert.deepEqual(rows, [{ order_id: orderId, result: 'confirmed' }]);
    assert.equal(await getOrderStatus(api.pool, orderId), 'confirmed');
  });

  test('同じ通知を10回送っても、購入確定は1回（順番に送る場合）', async () => {
    const orderId = await hold('buyer-1', [1]);
    const paidAt = new Date();

    for (let i = 0; i < 10; i++) {
      assert.deepEqual(await api.pay(orderId, paidAt, 'same-id'), CONFIRMED);
    }

    const { rows } = await api.pool.query('SELECT order_id, result FROM payment_notifications');
    assert.deepEqual(rows, [{ order_id: orderId, result: 'confirmed' }]);
  });

  test('1つの注文が二重に支払われたら、1件だけ確定し、残りは返金扱い', async () => {
    const orderId = await hold('buyer-1', [1]);
    const paidAt = new Date();

    const responses = await Promise.all(Array.from({ length: 5 }, () => api.pay(orderId, paidAt)));

    const results = responses.map(({ body }) => body.result).toSorted();
    assert.deepEqual(results, ['confirmed', 'refunded', 'refunded', 'refunded', 'refunded']);
    assert.equal(await getOrderStatus(api.pool, orderId), 'confirmed');
    assert.deepEqual(await getSeat(api.pool, 1), { status: 'sold', orderId });
  });

  test('猶予中に届いた通知も、支払いが期限内なら確定する', async () => {
    const orderId = await hold('buyer-1', [1]);
    await startGracePeriod(api.pool, orderId);

    assert.deepEqual(await api.pay(orderId, paidInTime()), CONFIRMED);
    assert.deepEqual(await getSeat(api.pool, 1), { status: 'sold', orderId });
  });

  test('期限後の支払いは、席が誰にも渡っていなくても返金扱いにして席を空ける', async () => {
    const orderId = await hold('buyer-1', [1]);
    await startGracePeriod(api.pool, orderId);

    assert.deepEqual(await api.pay(orderId, new Date()), REFUNDED);
    assert.equal(await getOrderStatus(api.pool, orderId), 'refunded');
    assert.deepEqual(await getSeat(api.pool, 1), { status: 'available', orderId: null });
  });

  test('解放された後の通知でも、支払いが期限内で席が空いていれば確定する', async () => {
    const orderId = await hold('buyer-1', [1, 2]);
    await expireHold(api.pool, orderId);
    assert.equal(await releaseExpiredHolds(api.pool, 100), 2);

    assert.deepEqual(await api.pay(orderId, paidInTime()), CONFIRMED);
    assert.deepEqual(await getSeat(api.pool, 1), { status: 'sold', orderId });
    assert.deepEqual(await getSeat(api.pool, 2), { status: 'sold', orderId });
  });

  test('1席でも別の人に渡っていれば、席を奪わず全部を返金扱いにする', async () => {
    const orderId = await hold('buyer-1', [1, 2]);
    await expireHold(api.pool, orderId);
    const otherOrderId = await hold('buyer-2', [2]);

    assert.deepEqual(await api.pay(orderId, paidInTime()), REFUNDED);

    assert.deepEqual(await getSeat(api.pool, 1), { status: 'available', orderId: null });
    assert.deepEqual(await getSeat(api.pool, 2), { status: 'held', orderId: otherOrderId });
  });

  test('猶予が終わった後に別の席を取っていて4枚を超えるなら、返金扱いにする', async () => {
    const orderId = await hold('buyer-1', [1, 2]);
    await expireHold(api.pool, orderId);
    await hold('buyer-1', [3, 4, 5]);

    assert.deepEqual(await api.pay(orderId, paidInTime()), REFUNDED);
    assert.equal(await countTakenSeats(api.pool), 3);
  });

  test('決済と解放を同時に実行しても、注文と席の状態が食い違わない', async () => {
    for (let i = 0; i < 20; i++) {
      await api.reset();
      const orderId = await hold('buyer-1', [1, 2]);
      await expireHold(api.pool, orderId);

      const [payment] = await Promise.all([
        api.pay(orderId, paidInTime()),
        releaseExpiredHolds(api.pool, 100),
      ]);

      // 解放が先でも席は空いているので、取り直して確定する
      assert.deepEqual(payment, CONFIRMED);
      assert.deepEqual(await getSeat(api.pool, 1), { status: 'sold', orderId });
      assert.deepEqual(await getSeat(api.pool, 2), { status: 'sold', orderId });
    }
  });

  test('期限後の決済と解放を同時に実行しても、必ず返金扱いと空席になる', async () => {
    for (let i = 0; i < 20; i++) {
      await api.reset();
      const orderId = await hold('buyer-1', [1]);
      await expireHold(api.pool, orderId);

      const [payment] = await Promise.all([
        api.pay(orderId, new Date()),
        releaseExpiredHolds(api.pool, 100),
      ]);

      assert.deepEqual(payment, REFUNDED);
      assert.equal(await getOrderStatus(api.pool, orderId), 'refunded');
      assert.equal((await getSeat(api.pool, 1)).status, 'available');
    }
  });

  test('決済と、別の人の申し込みと、解放が重なっても、席は1人だけのものになる', async () => {
    for (let i = 0; i < 20; i++) {
      await api.reset();
      const orderId = await hold('buyer-1', [1]);
      await expireHold(api.pool, orderId);

      const [payment, other] = await Promise.all([
        api.pay(orderId, paidInTime()),
        api.hold('buyer-2', [1]),
        releaseExpiredHolds(api.pool, 100),
      ]);

      const seat = await getSeat(api.pool, 1);
      if (payment.body.result === 'confirmed') {
        assert.equal(other.body.error, 'seat_unavailable');
        assert.deepEqual(seat, { status: 'sold', orderId });
      } else {
        assert.equal(other.status, 201);
        assert.deepEqual(seat, { status: 'held', orderId: other.body.orderId });
      }
    }
  });

  test('決済と同じ人の新しい申し込みが重なっても、4枚を超えない', async () => {
    for (let i = 0; i < 20; i++) {
      await api.reset();
      const orderId = await hold('buyer-1', [1, 2, 3, 4]);
      await expireHold(api.pool, orderId);

      await Promise.all([
        api.pay(orderId, paidInTime()),
        ...[5, 6, 7, 8].map((seatNumber) => api.hold('buyer-1', [seatNumber])),
      ]);

      assert.equal(await countTakenSeats(api.pool), 4);
    }
  });

  test('同じ通知IDで注文が違えば断る', async () => {
    const first = await hold('buyer-1', [1]);
    const second = await hold('buyer-2', [2]);
    const paidAt = new Date();

    const responses = await Promise.all([
      api.pay(first, paidAt, 'same-id'),
      api.pay(second, paidAt, 'same-id'),
    ]);

    assert.equal(countStatus(responses, 200), 1);
    assert.equal(countStatus(responses, 409), 1);
    const statuses = [
      await getOrderStatus(api.pool, first),
      await getOrderStatus(api.pool, second),
    ];
    assert.deepEqual(statuses.toSorted(), ['confirmed', 'held']);
  });

  test('存在しない注文と、形式が正しくない通知は断る', async () => {
    assert.equal((await api.pay('999', new Date())).status, 404);
    assert.equal((await api.pay('abc', new Date())).status, 400);
  });
});
