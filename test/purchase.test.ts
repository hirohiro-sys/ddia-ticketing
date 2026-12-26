import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { Purchase } from '../src/purchase/common.ts';
import { purchaseDoubleSaleProtected } from '../src/purchase/double-sale-protected.ts';
import { purchaseProtected } from '../src/purchase/protected.ts';
import { purchaseUnprotected } from '../src/purchase/unprotected.ts';
import {
  buySameSeatBy200Buyers,
  buyTenSeatsByOneBuyer,
  countOrders,
  countSoldSeats,
  countStatus,
  startTestApi,
  type TestApi,
} from './support.ts';

function describeWithApi(name: string, purchase: Purchase, define: (api: () => TestApi) => void) {
  describe(name, () => {
    let api: TestApi;
    before(async () => {
      api = await startTestApi(purchase);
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

describeWithApi('対策なしの購入処理', purchaseUnprotected, (api) => {
  test('同じ席が2人以上に売れることがある', async () => {
    await assertReproduces(async () => {
      await api().reset();
      return countStatus(await buySameSeatBy200Buyers(api()), 201) >= 2;
    });
  });
});

describeWithApi('二重販売だけを防ぐ購入処理', purchaseDoubleSaleProtected, (api) => {
  test('200人が同じ1席に申し込んでも、成功は1人だけ', async () => {
    assert.equal(countStatus(await buySameSeatBy200Buyers(api()), 201), 1);
  });

  test('1人で5席以上買えることがある', async () => {
    await assertReproduces(async () => {
      await api().reset();
      await buyTenSeatsByOneBuyer(api());
      return (await countSoldSeats(api().pool)) >= 5;
    });
  });
});

describeWithApi('両方を防ぐ購入処理', purchaseProtected, (api) => {
  test('200人が同じ1席に申し込んでも、成功は1人だけ（10回連続）', async () => {
    for (let i = 0; i < 10; i++) {
      await api().reset();
      const responses = await buySameSeatBy200Buyers(api());
      assert.equal(countStatus(responses, 201), 1);
      assert.equal(countStatus(responses, 409), 199);
      assert.equal(await countOrders(api().pool), 1);
    }
  });

  test('1人が別々の10席に同時に申し込んでも、成功は4席だけ（10回連続）', async () => {
    for (let i = 0; i < 10; i++) {
      await api().reset();
      const responses = await buyTenSeatsByOneBuyer(api());
      assert.equal(countStatus(responses, 201), 4);
      assert.equal(countStatus(responses, 409), 6);
      assert.equal(await countSoldSeats(api().pool), 4);
    }
  });

  test('1回で5席の申し込みは断る', async () => {
    const response = await api().buy('buyer-1', [1, 2, 3, 4, 5]);
    assert.equal(response.status, 400);
    assert.equal(await countSoldSeats(api().pool), 0);
  });

  test('3席中1席が売約済みなら、残り2席も注文も変わらない', async () => {
    assert.equal((await api().buy('buyer-1', [3])).status, 201);

    const response = await api().buy('buyer-2', [1, 2, 3]);

    assert.deepEqual(response, { status: 409, body: { error: 'seat_unavailable' } });
    const { rows } = await api().pool.query(
      'SELECT seat_number, status FROM seats WHERE seat_number <= 3 ORDER BY seat_number',
    );
    assert.deepEqual(rows, [
      { seat_number: 1, status: 'available' },
      { seat_number: 2, status: 'available' },
      { seat_number: 3, status: 'sold' },
    ]);
    assert.equal(await countOrders(api().pool), 1);
  });

  test('別々の人が同じ2席を逆の順で申し込んでも、デッドロックしない', async () => {
    for (let i = 0; i < 20; i++) {
      await api().reset();
      const responses = await Promise.all(
        Array.from({ length: 10 }, (_, n) => api().buy(`buyer-${n}`, n % 2 ? [1, 2] : [2, 1])),
      );
      assert.equal(countStatus(responses, 201), 1);
      assert.equal(countStatus(responses, 409), 9);
    }
  });

  test('枚数制限は、購入済みの席も含めて数える', async () => {
    assert.equal((await api().buy('buyer-1', [1, 2, 3])).status, 201);
    assert.deepEqual(await api().buy('buyer-1', [4, 5]), {
      status: 409,
      body: { error: 'limit_exceeded' },
    });
    assert.equal((await api().buy('buyer-1', [4])).status, 201);
  });

  test('同じ席を重複して指定した申し込みは断る', async () => {
    assert.equal((await api().buy('buyer-1', [1, 1])).status, 400);
  });
});
