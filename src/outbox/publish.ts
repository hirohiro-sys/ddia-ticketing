import type { KafkaJS } from '@confluentinc/kafka-javascript';
import type pg from 'pg';
import { withTransaction } from '../db.ts';
import type { Message } from './message.ts';

type OutboxRow = Message & { key: string };

/** Kafkaに書き込まれたことを確認するまで待つプロデューサーを作る。 */
export function createProducer(kafka: KafkaJS.Kafka): KafkaJS.Producer {
  return kafka.producer({ kafkaJS: { acks: -1, idempotent: true } });
}

export async function sendMessages(
  producer: KafkaJS.Producer,
  topic: string,
  rows: OutboxRow[],
): Promise<void> {
  await producer.send({
    topic,
    messages: rows.map(({ key, ...message }) => ({ key, value: JSON.stringify(message) })),
  });
}

/**
 * 未送信のイベントを、最大limit件までKafkaへ送る。送った件数を返す。
 *
 * 「最後に送った番号より大きいもの」ではなく「未送信のもの」を読む。
 * 番号の小さいイベントが、後からコミットされることがあるため。
 * 送信後、送信済みにする前に止まると、次の回で同じイベントをもう一度送る。
 * afterSendは、その「送信後、送信済みにする前」に呼ぶ。
 */
export function publishPending(
  pool: pg.Pool,
  producer: KafkaJS.Producer,
  topic: string,
  limit: number,
  afterSend: () => Promise<void> = async () => {},
): Promise<number> {
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<OutboxRow>(
      `SELECT message_id AS "messageId", type, key, payload
         FROM outbox
        WHERE sent_at IS NULL
        ORDER BY position
        LIMIT $1
          FOR UPDATE`,
      [limit],
    );
    if (rows.length === 0) return 0;
    await sendMessages(producer, topic, rows);
    await afterSend();
    await client.query(
      'UPDATE outbox SET sent_at = clock_timestamp() WHERE message_id = ANY($1)',
      [rows.map(({ messageId }) => messageId)],
    );
    return rows.length;
  });
}
