import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { DB_POOL_SIZE } from '../src/db.ts';
import { holdProtected } from '../src/hold/protected.ts';
import { countTakenSeats, startTestApi, type TestApi } from './support.ts';

const MAX_WAITING = 2;

describe('混雑したとき', () => {
  let api: TestApi;
  before(async () => {
    api = await startTestApi(holdProtected, undefined, MAX_WAITING);
  });
  beforeEach(() => api.reset());
  after(() => api.close());

  /** DB接続をすべて使い切った状態を作る。返り値を呼ぶと、接続を返す。 */
  async function occupyConnections(): Promise<() => void> {
    const clients = await Promise.all(
      Array.from({ length: DB_POOL_SIZE }, () => api.pool.connect()),
    );
    return () => clients.forEach((client) => client.release());
  }

  async function waitForQueue(length: number): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (api.pool.waitingCount < length) {
      if (Date.now() > deadline) assert.fail(`DB接続を待つ処理が${length}件にならない`);
      await sleep(5);
    }
  }

  test('待っている処理が上限に達したら、新しい申し込みをすぐに断る。並んだ申し込みは処理する', async () => {
    const releaseConnections = await occupyConnections();
    const queued = [api.hold('buyer-1', [1]), api.hold('buyer-2', [2])];
    await waitForQueue(MAX_WAITING);

    const refused = await api.hold('buyer-3', [3], 'retry-key');
    assert.deepEqual(refused, { status: 503, body: { error: 'busy' } });

    releaseConnections();
    assert.deepEqual((await Promise.all(queued)).map(({ status }) => status), [201, 201]);
    // 断った申し込みは何も残さないので、同じキーでやり直せる
    assert.equal(await countTakenSeats(api.pool), 2);
    assert.equal((await api.hold('buyer-3', [3], 'retry-key')).status, 201);
  });

  test('一斉に届いても、上限を超えて並ばせない', async () => {
    const releaseConnections = await occupyConnections();
    const responses = Array.from({ length: 50 }, (_, i) => api.hold(`buyer-${i}`, [i + 1]));
    const refused = await Promise.all(
      responses.map((response) =>
        Promise.race([response.then(({ status }) => status), sleep(1_000, 'waiting')]),
      ),
    );
    assert.equal(refused.filter((status) => status === 503).length, 50 - MAX_WAITING);

    releaseConnections();
    await Promise.all(responses);
    assert.equal(await countTakenSeats(api.pool), MAX_WAITING);
  });

  test('支払いの通知は、上限に達していても断らない', async () => {
    const { body } = await api.hold('buyer-1', [1]);
    const releaseConnections = await occupyConnections();
    const queued = [api.hold('buyer-2', [2]), api.hold('buyer-3', [3])];
    await waitForQueue(MAX_WAITING);

    const payment = api.pay(body.orderId!, new Date());
    await waitForQueue(MAX_WAITING + 1);
    releaseConnections();

    assert.deepEqual(await payment, { status: 200, body: { result: 'confirmed' } });
    await Promise.all(queued);
  });
});
