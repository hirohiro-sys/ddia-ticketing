import { createPool } from '../db.ts';
import { requireEnv } from '../env.ts';
import { createKafka, ensureTopic, TOPIC, VIEW_GROUP_ID } from '../kafka.ts';
import { pauseIfRequested } from '../pause.ts';
import { applyMessage } from './apply.ts';
import { consumeMessages } from './consume.ts';

const kafka = createKafka(requireEnv('KAFKA_BROKERS'));
const pool = createPool(requireEnv('DATABASE_URL'));
pool.on('error', (error) => console.error('待機中のDB接続でエラーが発生しました', error));

await ensureTopic(kafka, TOPIC);
const consumer = await consumeMessages(kafka, pool, {
  topic: TOPIC,
  groupId: VIEW_GROUP_ID,
  apply: applyMessage,
  afterApply: () => pauseIfRequested('after-apply'),
});
console.log('ビュー更新プロセスを起動しました');

process.once('SIGTERM', async () => {
  await consumer.disconnect();
  await pool.end();
});
