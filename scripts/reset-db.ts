import { createPool, resetDatabase } from '../src/db.ts';
import { requireEnv } from '../src/env.ts';
import { createKafka, deleteAllMessages, ensureTopic, TOPIC } from '../src/kafka.ts';

const kafka = createKafka(requireEnv('KAFKA_BROKERS'));
const pool = createPool(requireEnv('DATABASE_URL'));
await ensureTopic(kafka, TOPIC);
// 古いイベントを残すと、イベントからビューを作り直したときに数字が合わなくなる
await resetDatabase(pool, () => deleteAllMessages(kafka, TOPIC));
await pool.end();
console.log('表を作り直し、初期データを入れました。Kafkaのイベントも消しました');
