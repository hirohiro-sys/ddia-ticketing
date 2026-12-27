import { setTimeout as sleep } from 'node:timers/promises';
import { createPool } from '../db.ts';
import { positiveNumberEnv, requireEnv } from '../env.ts';
import { createKafka, ensureTopic, TOPIC } from '../kafka.ts';
import { pauseIfRequested } from '../pause.ts';
import { createProducer, publishPending } from './publish.ts';

const PUBLISH_LIMIT = 100;

const intervalMs = positiveNumberEnv('PUBLISH_INTERVAL_SECONDS', 1) * 1000;
const kafka = createKafka(requireEnv('KAFKA_BROKERS'));
const pool = createPool(requireEnv('DATABASE_URL'));
pool.on('error', (error) => console.error('待機中のDB接続でエラーが発生しました', error));

const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());

await ensureTopic(kafka, TOPIC);
const producer = createProducer(kafka);
await producer.connect();

console.log(`送信プロセスを起動しました（${intervalMs / 1000}秒ごと、1回に最大${PUBLISH_LIMIT}件）`);
while (!stop.signal.aborted) {
  let published = 0;
  try {
    published = await publishPending(pool, producer, TOPIC, PUBLISH_LIMIT, () =>
      pauseIfRequested('after-send'),
    );
    if (published > 0) console.log(`${published}件のイベントを送りました`);
  } catch (error) {
    console.error('送信に失敗しました。次の回でやり直します', error);
  }
  // 上限まで送ったときは残りがあるかもしれないので、待たずに続ける
  if (published < PUBLISH_LIMIT) {
    await sleep(intervalMs, undefined, { signal: stop.signal }).catch(() => {});
  }
}
await producer.disconnect();
await pool.end();
