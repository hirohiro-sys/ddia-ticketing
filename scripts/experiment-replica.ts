import { setTimeout as sleep } from 'node:timers/promises';
import { holdProtected } from '../src/hold/protected.ts';
import { countOrders, startTestApi } from '../test/support.ts';

const RUNS = 30;

const api = await startTestApi(holdProtected);

async function isShownAsAvailable(seatNumber: number): Promise<boolean> {
  const { body } = await api.listSeats();
  return body.seats!.some((seat) => seat.seatNumber === seatNumber);
}

type Run = {
  shownAfterHold: boolean;
  firstTry: number;
  shownAfterRefusal: boolean;
  secondTry: number;
  /** Aさんの仮押さえが成功してから、空席表示に反映されるまで（ミリ秒） */
  lag: number;
};

/** Aさんが席を取った直後に、Bさんが古い空席表示を見て、2回申し込む。 */
async function buyFromStaleList(seatNumber: number): Promise<Run> {
  const { status } = await api.hold(`a-${seatNumber}`, [seatNumber]);
  if (status !== 201) throw new Error(`仮押さえに失敗しました（${status}）`);
  const heldAt = performance.now();
  const shownAfterHold = await isShownAsAvailable(seatNumber);
  const firstTry = await api.hold(`b-${seatNumber}`, [seatNumber]);
  const shownAfterRefusal = await isShownAsAvailable(seatNumber);
  const secondTry = await api.hold(`b-${seatNumber}`, [seatNumber]);
  while (await isShownAsAvailable(seatNumber)) await sleep(1);
  const lag = performance.now() - heldAt;
  return {
    shownAfterHold,
    firstTry: firstTry.status,
    shownAfterRefusal,
    secondTry: secondTry.status,
    lag,
  };
}

function describeLags(lags: number[]): string {
  const sorted = lags.toSorted((a, b) => a - b);
  const median = (sorted[RUNS / 2 - 1]! + sorted[RUNS / 2]!) / 2;
  const format = (value: number) => `${value.toFixed(0)}ミリ秒`;
  return `中央値${format(median)}、最小${format(sorted[0]!)}、最大${format(sorted.at(-1)!)}`;
}

async function measure(name: string): Promise<void> {
  await api.reset();
  await api.waitForReplica();
  const runs: Promise<Run>[] = [];
  // 1席ずつ順番に待つと長いので、時間をずらして重ねる
  for (let seat = 1; seat <= RUNS; seat++) {
    runs.push(buyFromStaleList(seat));
    await sleep(200);
  }
  const results = await Promise.all(runs);
  const count = (matches: (run: Run) => boolean) => `${RUNS}回中${results.filter(matches).length}回`;
  console.log(`\n${name}`);
  console.log(`  Aさんが取った直後、席が空席に見えた: ${count((run) => run.shownAfterHold)}`);
  console.log(`  Bさんの申し込みが断られた: ${count((run) => run.firstTry === 409)}`);
  console.log(`  断られた直後も、空席に見えた: ${count((run) => run.shownAfterRefusal)}`);
  console.log(`  Bさんの2回目の申し込みが断られた: ${count((run) => run.secondTry === 409)}`);
  console.log(`  注文の数: ${await countOrders(api.pool)}件`);
  console.log(`  仮押さえの成功から、空席表示に反映されるまで: ${describeLags(results.map((run) => run.lag))}`);
}

try {
  await api.reset();
  await api.waitForReplica();
  const { rows } = await api.replicaPool.query<{ delay: string }>(
    `SELECT current_setting('recovery_min_apply_delay') AS delay`,
  );
  await measure(`読み取り用DBを${rows[0]!.delay}遅らせる`);

  await api.replicaPool.query('ALTER SYSTEM SET recovery_min_apply_delay = 0');
  await api.replicaPool.query('SELECT pg_reload_conf()');
  await sleep(500);
  await measure('わざと遅らせない');
} finally {
  // 設定ファイルに書いた、元の遅れに戻す
  await api.replicaPool.query('ALTER SYSTEM RESET recovery_min_apply_delay');
  await api.replicaPool.query('SELECT pg_reload_conf()');
  await api.close();
}
