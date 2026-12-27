import { KafkaJS } from '@confluentinc/kafka-javascript';

export const TOPIC = 'seat-changes';

/** ビュー更新プロセスの読み取り位置を、Kafkaに記録するときの名前。 */
export const VIEW_GROUP_ID = 'view-updater';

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

/** トピックに届いているイベントのうち、groupIdの読み取り位置がまだ進んでいない件数。 */
export async function countUnprocessed(
  admin: KafkaJS.Admin,
  { topic, groupId }: { topic: string; groupId: string },
): Promise<number> {
  const ends = await admin.fetchTopicOffsets(topic);
  const [group] = await admin.fetchOffsets({ groupId, topics: [topic] });
  const committed = new Map(
    group?.partitions.map(({ partition, offset }) => [partition, Number(offset)]),
  );
  return ends.reduce(
    // まだ1件も処理していない列の読み取り位置は、数字にならないか負になる。
    // イベントを消した列では、残っている先頭（low）より前は数えない
    (sum, { partition, high, low }) =>
      sum + Number(high) - Math.max(committed.get(partition) || 0, Number(low)),
    0,
  );
}
