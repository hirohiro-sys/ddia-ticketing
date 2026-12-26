import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { holdProtected } from '../src/hold/protected.ts';
import { releaseExpiredHolds } from '../src/release/release.ts';
import { countTakenSeats, expireHold, startGracePeriod, startTestApi, type TestApi } from './support.ts';

describe('解放プロセス', () => {
  let api: TestApi;
  before(async () => {
    api = await startTestApi(holdProtected);
  });
  beforeEach(() => api.reset());
  after(() => api.close());

  async function holdAndExpire(buyerId: string, seatNumbers: number[]): Promise<void> {
    const { body } = await api.hold(buyerId, seatNumbers);
    await expireHold(api.pool, body.orderId!);
  }

  test('猶予が終わった席だけを空席に戻す', async () => {
    await holdAndExpire('buyer-1', [1, 2]);
    const { body } = await api.hold('buyer-2', [3]);
    await startGracePeriod(api.pool, body.orderId!);

    assert.equal(await releaseExpiredHolds(api.pool, 100), 2);

    const { rows } = await api.pool.query(
      `SELECT seat_number, status FROM seats WHERE seat_number <= 3 ORDER BY seat_number`,
    );
    assert.deepEqual(rows, [
      { seat_number: 1, status: 'available' },
      { seat_number: 2, status: 'available' },
      { seat_number: 3, status: 'held' },
    ]);
  });

  test('1回に戻す席数は上限までで、残りは次の回で戻す', async () => {
    await holdAndExpire('buyer-1', [1, 2, 3]);

    assert.equal(await releaseExpiredHolds(api.pool, 2), 2);
    assert.equal(await countTakenSeats(api.pool), 1);
    assert.equal(await releaseExpiredHolds(api.pool, 2), 1);
    assert.equal(await countTakenSeats(api.pool), 0);
  });

  test('ほかの処理がロック中の席は、待たずに飛ばす', async () => {
    await holdAndExpire('buyer-1', [1, 2]);
    const client = await api.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM seats WHERE seat_number = 1 FOR UPDATE');
      assert.equal(await releaseExpiredHolds(api.pool, 100), 1);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    assert.equal(await releaseExpiredHolds(api.pool, 100), 1);
  });

  test('2つ同時に動かしても、同じ席を二重に処理しない', async () => {
    await holdAndExpire('buyer-1', [1, 2, 3, 4]);
    await holdAndExpire('buyer-2', [5, 6, 7, 8]);

    const released = await Promise.all([
      releaseExpiredHolds(api.pool, 100),
      releaseExpiredHolds(api.pool, 100),
    ]);

    assert.equal(released[0]! + released[1]!, 8);
    assert.equal(await countTakenSeats(api.pool), 0);
  });
});
