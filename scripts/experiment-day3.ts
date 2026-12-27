import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { holdProtected } from '../src/hold/protected.ts';
import { applyMessage, type ApplyMessage } from '../src/view/apply.ts';
import { reconcile, type Reconciliation } from '../src/view/reconcile.ts';
import { applyMessageWithoutDedup } from '../src/view/without-dedup.ts';
import { startTestApi, startViewPipeline, type TestApi, type ViewPipeline } from '../test/support.ts';

const KILL_RUNS = 30;

async function withPipeline(
  apply: ApplyMessage,
  run: (api: TestApi, pipeline: ViewPipeline) => Promise<void>,
): Promise<void> {
  const api = await startTestApi(holdProtected);
  await api.reset();
  const pipeline = await startViewPipeline(api.pool, apply);
  await run(api, pipeline);
  await pipeline.close();
  await api.close();
}

async function check(api: TestApi): Promise<Reconciliation> {
  return (await reconcile(api.pool))[0]!;
}

function describeSeats({ viewAvailableSeats, actualAvailableSeats }: Reconciliation): string {
  return `ビュー${viewAvailableSeats}席、実際${actualAvailableSeats}席`;
}

/** 仮押さえを続けるプロセスを、最大0.3秒後に強制終了する。 */
async function holdAndKill(mode: 'direct' | 'outbox', topic: string): Promise<void> {
  const script = fileURLToPath(new URL('hold-until-killed.ts', import.meta.url));
  const child = spawn(process.execPath, [script, mode, topic], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await once(child.stdout, 'data');
  await sleep(Math.random() * 300);
  child.kill('SIGKILL');
  await once(child, 'exit');
  // 終了の直前に送ったコミットが、DBで終わるのを待つ
  await sleep(200);
}

async function measureKill(name: string, mode: 'direct' | 'outbox'): Promise<void> {
  await withPipeline(applyMessage, async (api, pipeline) => {
    const drifts: number[] = [];
    for (let i = 0; i < KILL_RUNS; i++) {
      await api.reset();
      await pipeline.publishAll();
      await holdAndKill(mode, pipeline.topic);
      if (mode === 'outbox') await pipeline.publishAll();
      await pipeline.waitForViews();
      const result = await check(api);
      drifts.push(result.viewAvailableSeats! - result.actualAvailableSeats);
    }
    const drifted = drifts.filter((drift) => drift !== 0);
    console.log(`  ${name}: ${KILL_RUNS}回中${drifted.length}回ずれた（ずれた席数: ${drifted.join(', ') || 'なし'}）`);
  });
}

async function measureDuplicate(name: string, apply: ApplyMessage): Promise<void> {
  await withPipeline(apply, async (api, pipeline) => {
    const { body } = await api.hold('buyer-1', [21]);
    await api.pay(body.orderId!, new Date());
    await pipeline.publishAll();
    await api.pool.query(`UPDATE outbox SET sent_at = NULL WHERE type = 'order_confirmed'`);
    await pipeline.publishAll();
    await pipeline.waitForViews();
    const { viewSales, actualSales } = await check(api);
    console.log(`  ${name}: ビュー${viewSales}円、実際${actualSales}円`);
  });
}

console.log('\nイベントが遅れて届くだけのとき');
await withPipeline(applyMessage, async (api, pipeline) => {
  await pipeline.publishAll();
  await pipeline.waitForViews();
  await api.hold('buyer-1', [1]);
  console.log(`  届く前:   ${describeSeats(await check(api))}`);
  await pipeline.publishAll();
  await pipeline.waitForViews();
  console.log(`  届いた後: ${describeSeats(await check(api))}`);
});

console.log(`\n仮押さえの途中でAPIを強制終了し、届いたイベントをすべて反映した後（${KILL_RUNS}回）`);
await measureKill('DBに保存した後、Kafkaへ直接送る', 'direct');
await measureKill('outboxに保存し、後から送る', 'outbox');

console.log('\n8,000円の購入確定イベントが2回届いた後');
await measureDuplicate('重複対策なし', applyMessageWithoutDedup);
await measureDuplicate('重複対策あり', applyMessage);
