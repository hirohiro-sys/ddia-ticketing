import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { Hold } from '../src/hold/common.ts';
import { holdDoubleSaleProtected } from '../src/hold/double-sale-protected.ts';
import { holdProtected } from '../src/hold/protected.ts';
import { holdUnprotected } from '../src/hold/unprotected.ts';
import {
  holdSameSeatBy200Buyers,
  holdTenSeatsByOneBuyer,
  countOrders,
  expireHold,
  getSeat,
  sendSameHoldTenTimes,
  startGracePeriod,
  countTakenSeats,
  countStatus,
  startTestApi,
  type TestApi,
} from './support.ts';

function describeWithApi(name: string, hold: Hold, define: (api: () => TestApi) => void) {
  describe(name, () => {
    let api: TestApi;
    before(async () => {
      api = await startTestApi(hold);
    });
    beforeEach(() => api.reset());
    after(() => api.close());
    define(() => api);
  });
}

/** 競合は毎回起きるとは限らないため、起きるまで最大10回試す。 */
async function assertReproduces(attempt: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 10; i++) {
    if (await attempt()) return;
  }
  assert.fail('10回試しても再現しなかった');
}

describeWithApi('対策なしの仮押さえ処理', holdUnprotected, (api) => {
  test('同じ席が2人以上に売れることがある', async () => {
    await assertReproduces(async () => {
      await api().reset();
      return countStatus(await holdSameSeatBy200Buyers(api()), 201) >= 2;
    });
  });
});

describeWithApi('二重販売だけを防ぐ仮押さえ処理', holdDoubleSaleProtected, (api) => {
  test('200人が同じ1席に申し込んでも、成功は1人だけ', async () => {
    assert.equal(countStatus(await holdSameSeatBy200Buyers(api()), 201), 1);
  });

  test('1人で5席以上買えることがある', async () => {
    await assertReproduces(async () => {
      await api().reset();
      await holdTenSeatsByOneBuyer(api());
      return (await countTakenSeats(api().pool)) >= 5;
    });
  });
});

describeWithApi('両方を防ぐ仮押さえ処理', holdProtected, (api) => {
  test('200人が同じ1席に申し込んでも、成功は1人だけ（10回連続）', async () => {
    for (let i = 0; i < 10; i++) {
      await api().reset();
      const responses = await holdSameSeatBy200Buyers(api());
      assert.equal(countStatus(responses, 201), 1);
      assert.equal(countStatus(responses, 409), 199);
      assert.equal(await countOrders(api().pool), 1);
    }
  });

  test('1人が別々の10席に同時に申し込んでも、成功は4席だけ（10回連続）', async () => {
    for (let i = 0; i < 10; i++) {
      await api().reset();
      const responses = await holdTenSeatsByOneBuyer(api());
      assert.equal(countStatus(responses, 201), 4);
      assert.equal(countStatus(responses, 409), 6);
      assert.equal(await countTakenSeats(api().pool), 4);
    }
  });

  test('1回で5席の申し込みは断る', async () => {
    const response = await api().hold('buyer-1', [1, 2, 3, 4, 5]);
    assert.equal(response.status, 400);
    assert.equal(await countTakenSeats(api().pool), 0);
  });

  test('3席中1席が取られていれば、残り2席も注文も変わらない', async () => {
    assert.equal((await api().hold('buyer-1', [3])).status, 201);

    const response = await api().hold('buyer-2', [1, 2, 3]);

    assert.deepEqual(response, { status: 409, body: { error: 'seat_unavailable' } });
    const { rows } = await api().pool.query(
      'SELECT seat_number, status FROM seats WHERE seat_number <= 3 ORDER BY seat_number',
    );
    assert.deepEqual(rows, [
      { seat_number: 1, status: 'available' },
      { seat_number: 2, status: 'available' },
      { seat_number: 3, status: 'held' },
    ]);
    assert.equal(await countOrders(api().pool), 1);
  });

  test('別々の人が同じ2席を逆の順で申し込んでも、デッドロックしない', async () => {
    for (let i = 0; i < 20; i++) {
      await api().reset();
      const responses = await Promise.all(
        Array.from({ length: 10 }, (_, n) => api().hold(`buyer-${n}`, n % 2 ? [1, 2] : [2, 1])),
      );
      assert.equal(countStatus(responses, 201), 1);
      assert.equal(countStatus(responses, 409), 9);
    }
  });

  test('枚数制限は、仮押さえ中の席も含めて数える', async () => {
    assert.equal((await api().hold('buyer-1', [1, 2, 3])).status, 201);
    assert.deepEqual(await api().hold('buyer-1', [4, 5]), {
      status: 409,
      body: { error: 'limit_exceeded' },
    });
    assert.equal((await api().hold('buyer-1', [4])).status, 201);
  });

  test('同じ席を重複して指定した申し込みは断る', async () => {
    assert.equal((await api().hold('buyer-1', [1, 1])).status, 400);
  });

  test('同じ申し込みを10回送っても、注文は1件（同時に送る場合）', async () => {
    const responses = await sendSameHoldTenTimes(api());

    assert.equal(countStatus(responses, 201), 1);
    assert.equal(countStatus(responses, 200), 9);
    assert.equal(new Set(responses.map(({ body }) => body.orderId)).size, 1);
    assert.equal(await countOrders(api().pool), 1);
  });

  test('同じ申し込みを10回送っても、注文は1件（順番に送る場合）', async () => {
    const first = await api().hold('buyer-1', [2, 1], 'same-key');
    assert.equal(first.status, 201);
    for (let i = 0; i < 9; i++) {
      // 席の並び順だけが違う申し込みは、同じ中身とみなす
      const resent = await api().hold('buyer-1', [1, 2], 'same-key');
      assert.deepEqual(resent, { status: 200, body: first.body });
    }
    assert.equal(await countOrders(api().pool), 1);
  });

  test('同じ要求キーで席か購入者が違えば断る', async () => {
    assert.equal((await api().hold('buyer-1', [1], 'same-key')).status, 201);
    const rejected = { status: 409, body: { error: 'request_key_reused' } };

    assert.deepEqual(await api().hold('buyer-1', [2], 'same-key'), rejected);
    assert.deepEqual(await api().hold('buyer-2', [1], 'same-key'), rejected);
    assert.equal(await countTakenSeats(api().pool), 1);
  });

  test('別々の人が同じ要求キーで同時に申し込んでも、成功は1人だけ', async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) => api().hold(`buyer-${i}`, [i + 1], 'same-key')),
    );
    assert.equal(countStatus(responses, 201), 1);
    assert.equal(countStatus(responses, 409), 9);
    assert.equal(await countTakenSeats(api().pool), 1);
  });

  test('失敗した申し込みを同じ要求キーで再送すると、もう一度試す', async () => {
    const other = await api().hold('buyer-2', [1]);
    assert.equal((await api().hold('buyer-1', [1], 'retry-key')).body.error, 'seat_unavailable');
    assert.equal((await api().hold('buyer-1', [1], 'retry-key')).body.error, 'seat_unavailable');

    await expireHold(api().pool, other.body.orderId!);

    assert.equal((await api().hold('buyer-1', [1], 'retry-key')).status, 201);
  });

  test('解放プロセスが止まっていても、猶予が終わった席を別の人が取れる', async () => {
    const first = await api().hold('buyer-1', [1]);
    assert.equal((await api().hold('buyer-2', [1])).body.error, 'seat_unavailable');

    await expireHold(api().pool, first.body.orderId!);

    const second = await api().hold('buyer-2', [1]);
    assert.equal(second.status, 201);
    assert.equal((await getSeat(api().pool, 1)).orderId, second.body.orderId);
  });

  test('解放プロセスが止まっていても、猶予が終わった分は4枚に数えない', async () => {
    const first = await api().hold('buyer-1', [1, 2, 3, 4]);
    assert.equal((await api().hold('buyer-1', [5])).body.error, 'limit_exceeded');

    await expireHold(api().pool, first.body.orderId!);

    assert.equal((await api().hold('buyer-1', [5, 6, 7, 8])).status, 201);
  });

  test('猶予中の席は、別の人が取れず、本人の4枚にも数える', async () => {
    const { body } = await api().hold('buyer-1', [1, 2, 3, 4]);
    await startGracePeriod(api().pool, body.orderId!);

    assert.equal((await api().hold('buyer-2', [1])).body.error, 'seat_unavailable');
    assert.equal((await api().hold('buyer-1', [5])).body.error, 'limit_exceeded');
  });

  test('猶予が終わった同じ席に200人が申し込んでも、成功は1人だけ', async () => {
    const first = await api().hold('buyer-0', [1]);
    await expireHold(api().pool, first.body.orderId!);

    assert.equal(countStatus(await holdSameSeatBy200Buyers(api()), 201), 1);
  });
});
