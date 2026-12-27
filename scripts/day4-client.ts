import { randomUUID } from 'node:crypto';
import { createPool } from '../src/db.ts';
import { requireEnv } from '../src/env.ts';
import { createKafka, TOPIC, withAdmin } from '../src/kafka.ts';

/** experiment-day4.shが、APIのコンテナの中で使う。 */
const API_URL = 'http://localhost:3000';

async function post(path: string, body: unknown): Promise<{ status: number; ms: number; body: any }> {
  const start = performance.now();
  const response = await fetch(API_URL + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json(), ms: performance.now() - start };
}

/** firstからlastまでの席を1席ずつ、別々の人が仮押さえして支払う。 */
async function buy(first: number, last: number): Promise<void> {
  const statuses = new Map<number, number>();
  const times: number[] = [];
  const add = ({ status, ms }: { status: number; ms: number }) => {
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
    times.push(ms);
  };
  for (let seat = first; seat <= last; seat++) {
    const hold = await post('/holds', {
      requestKey: randomUUID(),
      eventId: 1,
      buyerId: `buyer-${seat}`,
      seatNumbers: [seat],
    });
    add(hold);
    add(
      await post('/payment-notifications', {
        notificationId: randomUUID(),
        orderId: hold.body.orderId,
        paidAt: new Date().toISOString(),
      }),
    );
  }
  times.sort((a, b) => a - b);
  const summary = [...statuses].map(([status, count]) => `${status}が${count}件`).join('、');
  const median = times[Math.floor(times.length / 2)]!.toFixed(1);
  console.log(`  ${last - first + 1}人が購入: ${summary}（応答の中央値${median}ms、最大${times.at(-1)!.toFixed(1)}ms）`);
}

/** outbox、Kafka、処理済みの記録にあるイベントの件数を出す。--no-kafkaなら、Kafkaは調べない。 */
async function printCounts(withKafka: boolean): Promise<void> {
  const pool = createPool(requireEnv('DATABASE_URL'));
  const { rows } = await pool.query<{ total: number; unsent: number; processed: number }>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE sent_at IS NULL)::int AS unsent,
            (SELECT count(*)::int FROM processed_messages) AS processed
       FROM outbox`,
  );
  await pool.end();
  const { total, unsent, processed } = rows[0]!;
  let inKafka = '';
  if (withKafka) {
    const offsets = await withAdmin(createKafka(requireEnv('KAFKA_BROKERS')), (admin) =>
      admin.fetchTopicOffsets(TOPIC),
    );
    inKafka = `、Kafka ${offsets.reduce((sum, { high, low }) => sum + Number(high) - Number(low), 0)}件`;
  }
  console.log(`  outbox ${total}件（未送信${unsent}件）${inKafka}、処理済み ${processed}件`);
}

const [command, ...args] = process.argv.slice(2);
if (command === 'buy') await buy(Number(args[0]), Number(args[1]));
else if (command === 'counts') await printCounts(!args.includes('--no-kafka'));
else throw new Error('experiment-day4.shから実行してください');
