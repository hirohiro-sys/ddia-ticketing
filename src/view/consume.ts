import type { KafkaJS } from '@confluentinc/kafka-javascript';
import type pg from 'pg';
import { messageSchema } from '../outbox/message.ts';
import type { ApplyMessage } from './apply.ts';

export type ConsumeOptions = {
  topic: string;
  groupId: string;
  apply: ApplyMessage;
  /** DBへの保存後、読み取り位置を進める前に呼ぶ。 */
  afterApply?: () => Promise<void>;
};

/**
 * Kafkaからイベントを受け取り、ビューに反映し続ける。止めるときはdisconnectを呼ぶ。
 *
 * 読み取り位置は、DBへの保存が終わってから進める。反映に失敗したイベントは、
 * 飛ばすとビューがずれたままになるので、成功するまで同じ位置からやり直す。
 */
export async function consumeMessages(
  kafka: KafkaJS.Kafka,
  pool: pg.Pool,
  { topic, groupId, apply, afterApply = async () => {} }: ConsumeOptions,
): Promise<KafkaJS.Consumer> {
  const consumer = kafka.consumer({
    kafkaJS: { groupId, autoCommit: false, fromBeginning: true },
  });
  await consumer.connect();
  await consumer.subscribe({ topics: [topic] });
  await consumer.run({
    eachMessage: async ({ partition, message }) => {
      try {
        await apply(pool, messageSchema.parse(JSON.parse(String(message.value))));
      } catch (error) {
        console.error(`反映に失敗しました。やり直します（列${partition}の${message.offset}番）`, error);
        throw error;
      }
      await afterApply();
      const nextOffset = String(BigInt(message.offset) + 1n);
      await consumer.commitOffsets([{ topic, partition, offset: nextOffset }]);
    },
  });
  return consumer;
}
