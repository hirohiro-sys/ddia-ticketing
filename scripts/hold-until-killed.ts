import { randomUUID } from 'node:crypto';
import { createPool } from '../src/db.ts';
import { requireEnv } from '../src/env.ts';
import { holdProtected } from '../src/hold/protected.ts';
import { createKafka } from '../src/kafka.ts';
import { createProducer, sendMessages } from '../src/outbox/publish.ts';

/**
 * experiment-day3.tsが起動し、途中で強制終了するプロセス。席を1つずつ仮押さえする。
 * directなら、比較用として、DBに保存した後でKafkaへ直接送る。
 */
const [mode, topic] = process.argv.slice(2);
if (!topic) throw new Error('experiment-day3.tsから起動してください');

const pool = createPool(requireEnv('TEST_DATABASE_URL'));
const producer = createProducer(createKafka(requireEnv('KAFKA_BROKERS')));
await producer.connect();
await pool.query('SELECT 1');
console.log('ready');

for (let seatNumber = 1; seatNumber <= 100; seatNumber++) {
  const { order } = await holdProtected(
    pool,
    { requestKey: randomUUID(), eventId: 1, buyerId: `buyer-${seatNumber}`, seatNumbers: [seatNumber] },
    { paymentSeconds: 600, graceSeconds: 300 },
  );
  if (mode === 'direct') {
    await sendMessages(producer, topic, [
      {
        messageId: randomUUID(),
        key: '1',
        type: 'seats_taken',
        payload: { eventId: 1, orderId: order.orderId, seatNumbers: [seatNumber] },
      },
    ]);
  }
}
// 強制終了されるまで待つ
setInterval(() => {}, 1000);
