import { setTimeout as sleep } from 'node:timers/promises';
import { createPool } from '../db.ts';
import { positiveNumberEnv, requireEnv } from '../env.ts';
import { releaseExpiredHolds } from './release.ts';

const RELEASE_LIMIT = 100;

const intervalMs = positiveNumberEnv('RELEASE_INTERVAL_SECONDS', 5) * 1000;
const pool = createPool(requireEnv('DATABASE_URL'));
pool.on('error', (error) => console.error('待機中のDB接続でエラーが発生しました', error));

const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());

console.log(`解放プロセスを起動しました（${intervalMs / 1000}秒ごと、1回に最大${RELEASE_LIMIT}席）`);
while (!stop.signal.aborted) {
  try {
    const released = await releaseExpiredHolds(pool, RELEASE_LIMIT);
    if (released > 0) console.log(`猶予が終わった${released}席を空席に戻しました`);
  } catch (error) {
    console.error('解放に失敗しました。次の回でやり直します', error);
  }
  await sleep(intervalMs, undefined, { signal: stop.signal }).catch(() => {});
}
await pool.end();
