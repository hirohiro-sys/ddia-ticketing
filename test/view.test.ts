import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { withTransaction } from '../src/db.ts';
import { holdProtected } from '../src/hold/protected.ts';
import type { Change, Message } from '../src/outbox/message.ts';
import { recordMessage } from '../src/outbox/record.ts';
import { releaseExpiredHolds } from '../src/release/release.ts';
import { applyMessage, type ApplyMessage } from '../src/view/apply.ts';
import { reconcile } from '../src/view/reconcile.ts';
import { applyMessageWithoutDedup } from '../src/view/without-dedup.ts';
import {
  expireHold,
  paidInTime,
  startTestApi,
  startViewPipeline,
  type TestApi,
  type ViewPipeline,
} from './support.ts';

function describeWithPipeline(
  name: string,
  apply: ApplyMessage,
  define: (api: () => TestApi, pipeline: () => ViewPipeline) => void,
) {
  describe(name, () => {
    let api: TestApi;
    let pipeline: ViewPipeline;
    before(async () => {
      api = await startTestApi(holdProtected);
      await api.reset();
      pipeline = await startViewPipeline(api.pool, apply);
    });
    beforeEach(() => api.reset());
    after(async () => {
      await pipeline.close();
      await api.close();
    });
    define(
      () => api,
      () => pipeline,
    );
  });
}

describeWithPipeline('空席数ビューと売上ビュー', applyMessage, (api, pipeline) => {
  async function hold(buyerId: string, seatNumbers: number[]): Promise<string> {
    const { status, body } = await api().hold(buyerId, seatNumbers);
    assert.equal(status, 201);
    return body.orderId!;
  }

  /** たまったイベントをすべて反映し、ビューが期待どおりで、集計とも一致することを確かめる。 */
  async function assertViews(availableSeats: number, sales: number): Promise<void> {
    await pipeline().publishAll();
    await pipeline().waitForViews();
    assert.deepEqual(await reconcile(api().pool), [
      {
        eventId: 1,
        viewAvailableSeats: availableSeats,
        actualAvailableSeats: availableSeats,
        viewSales: sales,
        actualSales: sales,
        matches: true,
      },
    ]);
  }

  test('仮押さえ、購入確定、期限切れの解放の後、集計と一致する', async () => {
    await assertViews(100, 0);

    const paid = await hold('buyer-1', [20, 21]);
    const expired = await hold('buyer-2', [1, 2, 3]);
    await assertViews(95, 0);

    await api().pay(paid, new Date());
    await assertViews(95, 20000);

    // 猶予が終わっても、解放されるまでは空席に数えない
    await expireHold(api().pool, expired);
    await assertViews(95, 20000);

    await releaseExpiredHolds(api().pool, 100);
    await assertViews(98, 20000);
  });

  test('期限切れの席を別の人が引き継いだ後も、集計と一致する', async () => {
    const first = await hold('buyer-1', [1, 2]);
    await expireHold(api().pool, first);
    const second = await hold('buyer-2', [2, 3]);
    await assertViews(97, 0);

    // 席2が別の人に渡っているので、返金扱いになり、残っていた席1が空く
    assert.equal((await api().pay(first, paidInTime())).body.result, 'refunded');
    await api().pay(second, new Date());
    await assertViews(98, 24000);
  });

  test('解放された席を、遅れて届いた支払いで取り直した後も、集計と一致する', async () => {
    const orderId = await hold('buyer-1', [1]);
    await expireHold(api().pool, orderId);
    await releaseExpiredHolds(api().pool, 100);
    await assertViews(100, 0);

    assert.equal((await api().pay(orderId, paidInTime())).body.result, 'confirmed');
    await assertViews(99, 12000);
  });

  test('申し込み、決済、解放を同時に実行しても、集計と一致する', async () => {
    for (let round = 0; round < 5; round++) {
      await Promise.all(
        Array.from({ length: 40 }, async (_, i) => {
          const seat = Math.floor(Math.random() * 20) + 1;
          const { body } = await api().hold(`buyer-${round}-${i}`, [seat, seat + 1]);
          if (!body.orderId || Math.random() < 0.3) return;
          await expireHold(api().pool, body.orderId);
          if (Math.random() < 0.5) await api().pay(body.orderId, paidInTime());
          else await releaseExpiredHolds(api().pool, 100);
        }),
      );
      await pipeline().publishAll();
    }
    await pipeline().waitForViews();

    const [result] = await reconcile(api().pool);
    assert.equal(result!.matches, true, JSON.stringify(result));
  });

  test('同じイベントがすべて2回届いても、反映は1回分', async () => {
    const orderId = await hold('buyer-1', [1]);
    await api().pay(orderId, new Date());
    await pipeline().publishAll();

    await api().pool.query('UPDATE outbox SET sent_at = NULL');
    assert.equal(await pipeline().publishAll(), 3);

    await assertViews(99, 12000);
  });

  test('番号の小さいイベントが後からコミットされても、送り漏らさない', async () => {
    await pipeline().publishAll();
    const change = (orderId: string): Change => ({
      type: 'seats_taken',
      payload: { eventId: 1, orderId, seatNumbers: [1] },
    });

    await withTransaction(api().pool, async (slow) => {
      await recordMessage(slow, change('1'));
      await withTransaction(api().pool, (fast) => recordMessage(fast, change('2')));
      assert.equal(await pipeline().publishAll(), 1);
    });

    assert.equal(await pipeline().publishAll(), 1);
    await pipeline().waitForViews();
  });

  test('照合SQLは、ビューのずれを見つける', async () => {
    await assertViews(100, 0);
    await api().pool.query('UPDATE available_seat_counts SET available_seats = 99');
    assert.equal((await reconcile(api().pool))[0]!.matches, false);
  });
});

test('反映に失敗したイベントは飛ばさず、やり直す', async () => {
  const api = await startTestApi(holdProtected);
  await api.reset();
  let failures = 0;
  const failTwice: ApplyMessage = async (pool, message: Message) => {
    if (message.type === 'seats_taken' && failures < 2) {
      failures++;
      throw new Error('テスト用の失敗');
    }
    await applyMessage(pool, message);
  };
  const pipeline = await startViewPipeline(api.pool, failTwice);
  try {
    await api.hold('buyer-1', [1]);
    await pipeline.publishAll();
    await pipeline.waitForViews();

    assert.equal(failures, 2);
    const [result] = await reconcile(api.pool);
    assert.equal(result!.viewAvailableSeats, 99);
    assert.equal(result!.matches, true);
  } finally {
    await pipeline.close();
    await api.close();
  }
});

describeWithPipeline('重複対策なしの反映処理', applyMessageWithoutDedup, (api, pipeline) => {
  test('購入確定のイベントが2回届くと、売上が2回分になる', async () => {
    const { body } = await api().hold('buyer-1', [1]);
    await api().pay(body.orderId!, new Date());
    await pipeline().publishAll();
    await api().pool.query(`UPDATE outbox SET sent_at = NULL WHERE type = 'order_confirmed'`);
    await pipeline().publishAll();
    await pipeline().waitForViews();

    const [result] = await reconcile(api().pool);
    assert.equal(result!.viewSales, 24000);
    assert.equal(result!.actualSales, 12000);
    assert.equal(result!.matches, false);
  });
});
