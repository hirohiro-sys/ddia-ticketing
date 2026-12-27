import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { holdProtected } from '../src/hold/protected.ts';
import { publishPending } from '../src/outbox/publish.ts';
import { applyMessage } from '../src/view/apply.ts';
import { ViewUpdaterRunningError } from '../src/view/rebuild.ts';
import { reconcile } from '../src/view/reconcile.ts';
import { applyMessageWithoutDedup } from '../src/view/without-dedup.ts';
import { startTestApi, startViewPipeline, type TestApi, type ViewPipeline } from './support.ts';

describe('途中で止まった後の再開と、ビューの作り直し', () => {
  let api: TestApi;
  let pipeline: ViewPipeline;
  let afterApply = async () => {};
  before(async () => {
    api = await startTestApi(holdProtected);
  });
  beforeEach(async () => {
    afterApply = async () => {};
    await api.reset();
    pipeline = await startViewPipeline(api.pool, applyMessage, () => afterApply());
  });
  afterEach(() => pipeline.close());
  after(() => api.close());

  async function buySeat1(): Promise<void> {
    const { body } = await api.hold('buyer-1', [1]);
    await api.pay(body.orderId!, new Date());
  }

  async function assertViews(availableSeats: number, sales: number): Promise<void> {
    const [result] = await reconcile(api.pool);
    assert.equal(result!.viewAvailableSeats, availableSeats);
    assert.equal(result!.viewSales, sales);
    assert.equal(result!.matches, true);
  }

  test('送信後、送信済みにする前に止まると、もう一度送るが、反映は1回分', async () => {
    await buySeat1();
    const stopped = publishPending(api.pool, pipeline.producer, pipeline.topic, 100, async () => {
      throw new Error('テスト用の停止');
    });
    await assert.rejects(stopped, /テスト用の停止/);

    assert.equal(await pipeline.publishAll(), 3);
    await pipeline.waitForViews();
    await assertViews(99, 12000);
  });

  test('DBへの保存後、読み取り位置を進める前に止まると、もう一度読むが、反映は1回分', async () => {
    let calls = 0;
    afterApply = async () => {
      if (++calls === 2) throw new Error('テスト用の停止');
    };
    await buySeat1();
    await pipeline.publishAll();
    await pipeline.waitForViews();

    assert.equal(calls, 4); // 3件のうち1件を2回読む
    await assertViews(99, 12000);
  });

  test('ビューを空にしても、イベントから同じ内容に戻る', async () => {
    await buySeat1();
    await pipeline.publishAll();
    await pipeline.waitForViews();
    await pipeline.stopConsumer();

    await pipeline.clearViews();
    assert.equal((await reconcile(api.pool))[0]!.viewAvailableSeats, null);

    await pipeline.startConsumer();
    await pipeline.waitForViews();
    await assertViews(99, 12000);
  });

  test('ビュー更新プロセスが動いている間は、ビューを消さずに失敗する', async () => {
    await buySeat1();
    await pipeline.publishAll();
    await pipeline.waitForViews();

    await assert.rejects(pipeline.clearViews(), ViewUpdaterRunningError);
    await assertViews(99, 12000);
  });
});

describe('重複対策なしの反映処理で、途中で止まった後に再開する', () => {
  let api: TestApi;
  let pipeline: ViewPipeline;
  let afterApply = async () => {};
  before(async () => {
    api = await startTestApi(holdProtected);
  });
  beforeEach(async () => {
    afterApply = async () => {};
    await api.reset();
    pipeline = await startViewPipeline(api.pool, applyMessageWithoutDedup, () => afterApply());
    await pipeline.publishAll();
    await pipeline.waitForViews();
    await api.hold('buyer-1', [1]);
  });
  afterEach(() => pipeline.close());
  after(() => api.close());

  async function assertOneSeatTooFew(): Promise<void> {
    await pipeline.waitForViews();
    const [result] = await reconcile(api.pool);
    assert.equal(result!.viewAvailableSeats, 98);
    assert.equal(result!.actualAvailableSeats, 99);
  }

  test('送信後、送信済みにする前に止まると、1席が2席分減る', async () => {
    const stopped = publishPending(api.pool, pipeline.producer, pipeline.topic, 100, async () => {
      throw new Error('テスト用の停止');
    });
    await assert.rejects(stopped, /テスト用の停止/);
    await pipeline.publishAll();
    await assertOneSeatTooFew();
  });

  test('DBへの保存後、読み取り位置を進める前に止まると、1席が2席分減る', async () => {
    let stopped = false;
    afterApply = async () => {
      if (stopped) return;
      stopped = true;
      throw new Error('テスト用の停止');
    };
    await pipeline.publishAll();
    await assertOneSeatTooFew();
  });
});
