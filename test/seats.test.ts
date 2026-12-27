import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { holdProtected } from '../src/hold/protected.ts';
import { listAvailableSeats } from '../src/seats/available.ts';
import { countOrders, expireHold, startGracePeriod, startTestApi, type TestApi } from './support.ts';

describe('空席表示', () => {
  let api: TestApi;
  before(async () => {
    api = await startTestApi(holdProtected);
  });
  beforeEach(() => api.reset());
  after(() => api.close());

  async function seatNumbers(): Promise<number[]> {
    const seats = await listAvailableSeats(api.pool, 1);
    return seats!.map((seat) => seat.seatNumber);
  }

  test('空席だけを、席番号順に価格つきで返す', async () => {
    await api.hold('alice', [1]);
    const { body } = await api.hold('bob', [2]);
    await api.pay(body.orderId!, new Date());
    const seats = await listAvailableSeats(api.pool, 1);
    assert.equal(seats!.length, 98);
    assert.deepEqual(seats![0], { seatNumber: 3, price: 12000 });
    assert.deepEqual(seats!.at(-1), { seatNumber: 100, price: 8000 });
  });

  test('猶予中の席は数えず、猶予が終わった席は解放前でも数える', async () => {
    const { body } = await api.hold('alice', [1]);
    await startGracePeriod(api.pool, body.orderId!);
    assert.equal((await seatNumbers()).includes(1), false);
    await expireHold(api.pool, body.orderId!);
    assert.equal((await seatNumbers()).includes(1), true);
  });

  test('売り切れの公演は空の一覧、ない公演は404、正しくないIDは400を返す', async () => {
    await api.pool.query(`INSERT INTO events (id, name) VALUES (2, '席のない公演')`);
    await api.waitForReplica();
    assert.deepEqual(await api.listSeats(2), { status: 200, body: { seats: [] } });
    assert.deepEqual(await api.listSeats(999), { status: 404, body: { error: 'event_not_found' } });
    assert.equal((await api.listSeats('abc')).status, 400);
  });

  test('売れた席が空席に見えても、購入は断られる', async () => {
    await api.waitForReplica();
    const isShown = async () =>
      (await api.listSeats()).body.seats!.some((seat) => seat.seatNumber === 1);

    assert.equal((await api.hold('alice', [1])).status, 201);
    assert.equal(await isShown(), true, '読み取り用DBには、まだ写っていないはず');
    const refused = await api.hold('bob', [1]);
    assert.deepEqual(refused, { status: 409, body: { error: 'seat_unavailable' } });
    assert.equal(await countOrders(api.pool), 1);

    await api.waitForReplica();
    assert.equal(await isShown(), false);
  });
});
