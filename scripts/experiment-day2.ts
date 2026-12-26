import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import { holdProtected } from '../src/hold/protected.ts';
import { holdWithoutRequestKey } from '../src/hold/without-request-key.ts';
import { applyPayment } from '../src/payment/protected.ts';
import { applyPaymentUnprotected } from '../src/payment/unprotected.ts';
import { releaseExpiredHolds } from '../src/release/release.ts';
import { releaseExpiredHoldsUnprotected } from '../src/release/unprotected.ts';
import {
  countOrders,
  expireHold,
  getOrderStatus,
  getSeat,
  paidInTime,
  sendSameHoldTenTimes,
  startTestApi,
} from '../test/support.ts';

const RESEND_RUNS = 10;
const COLLISION_RUNS = 1000;
const SEAT_COUNT = 100;

/** 同じ結果が何回出たかを数えて表示する。 */
function printTally(name: string, outcomes: string[]): void {
  console.log(`  ${name}`);
  const tally = Map.groupBy(outcomes, (outcome) => outcome);
  for (const [outcome, { length }] of [...tally].toSorted()) {
    console.log(`    ${outcome}: ${length}回`);
  }
}

async function measureResend(name: string, hold: typeof holdProtected): Promise<void> {
  const api = await startTestApi(hold);
  const outcomes: string[] = [];
  for (let i = 0; i < RESEND_RUNS; i++) {
    await api.reset();
    const responses = await sendSameHoldTenTimes(api);
    const replies = Map.groupBy(responses, ({ status, body }) => body.error ?? String(status));
    const summary = [...replies].toSorted().map(([reply, { length }]) => `${reply}が${length}件`);
    outcomes.push(`注文${await countOrders(api.pool)}件、応答は${summary.join('と')}`);
  }
  await api.close();
  printTally(name, outcomes);
}

async function measureCollision(
  name: string,
  payment: typeof applyPayment,
  release: (pool: pg.Pool, limit: number) => Promise<number>,
): Promise<void> {
  const api = await startTestApi(holdProtected, payment);
  const outcomes: string[] = [];
  for (let i = 0; i < COLLISION_RUNS; i++) {
    if (i % SEAT_COUNT === 0) await api.reset();
    const seatNumber = (i % SEAT_COUNT) + 1;
    const orderId = (await api.hold(`buyer-${i}`, [seatNumber])).body.orderId!;
    await expireHold(api.pool, orderId);
    // 解放プロセスがいつ動くかは決まっていないので、開始を最大5ミリ秒ずらす
    await Promise.all([
      api.pay(orderId, paidInTime()),
      sleep(Math.random() * 5).then(() => release(api.pool, SEAT_COUNT)),
    ]);
    const seat = await getSeat(api.pool, seatNumber);
    outcomes.push(`注文は${await getOrderStatus(api.pool, orderId)}、席は${seat.status}`);
  }
  await api.close();
  printTally(name, outcomes);
}

console.log(`\n同じ申し込みを10件同時に送ったとき（${RESEND_RUNS}回）`);
await measureResend('要求キーなし', holdWithoutRequestKey);
await measureResend('要求キーあり', holdProtected);

console.log(`\n席を空ける時刻に、決済通知と解放が重なったとき（${COLLISION_RUNS}回）`);
await measureCollision('対策なし', applyPaymentUnprotected, releaseExpiredHoldsUnprotected);
await measureCollision('対策あり', applyPayment, releaseExpiredHolds);
