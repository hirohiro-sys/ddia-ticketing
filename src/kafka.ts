import { KafkaJS } from '@confluentinc/kafka-javascript';

export const TOPIC = 'seat-changes';

const PARTITIONS = 3;

export function createKafka(brokers: string): KafkaJS.Kafka {
  return new KafkaJS.Kafka({
    kafkaJS: { brokers: brokers.split(','), logLevel: KafkaJS.logLevel.ERROR },
  });
}

export async function withAdmin<T>(
  kafka: KafkaJS.Kafka,
  run: (admin: KafkaJS.Admin) => Promise<T>,
): Promise<T> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    return await run(admin);
  } finally {
    await admin.disconnect();
  }
}

/** トピックがなければ作る。ビューを作り直せるよう、イベントは無期限で残す。 */
export async function ensureTopic(kafka: KafkaJS.Kafka, topic: string): Promise<void> {
  await withAdmin(kafka, (admin) =>
    admin.createTopics({
      topics: [
        {
          topic,
          numPartitions: PARTITIONS,
          replicationFactor: 1,
          configEntries: [
            { name: 'cleanup.policy', value: 'delete' },
            { name: 'retention.ms', value: '-1' },
            { name: 'retention.bytes', value: '-1' },
          ],
        },
      ],
    }),
  );
}

/** トピックに残っているイベントをすべて消す。 */
export async function deleteAllMessages(kafka: KafkaJS.Kafka, topic: string): Promise<void> {
  await withAdmin(kafka, async (admin) => {
    const offsets = await admin.fetchTopicOffsets(topic);
    await admin.deleteTopicRecords({
      topic,
      partitions: offsets.map(({ partition, high }) => ({ partition, offset: high })),
    });
  });
}
