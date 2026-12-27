import type { KafkaJS } from '@confluentinc/kafka-javascript';
import type pg from 'pg';

/** Kafkaが返すエラーの番号。読み取り位置の記録がない。 */
const GROUP_ID_NOT_FOUND = 69;
/** Kafkaが返すエラーの番号。ビュー更新プロセスが動いている。 */
const NON_EMPTY_GROUP = 68;

export class ViewUpdaterRunningError extends Error {
  constructor() {
    super('ビュー更新プロセスが動いているので、ビューを消せません');
  }
}

/**
 * ビューと「処理済みイベント」の記録を空にし、読み取り位置を先頭に戻す。
 * この後でビュー更新プロセスを動かすと、残っているイベントからビューを作り直す。
 *
 * 読み取り位置を先に戻すのは、次の2つのため。
 * - ビュー更新プロセスが動いていると、Kafkaが拒否するので、何も消さずに失敗できる
 * - 途中で止まっても、ビューも処理済みの記録も残っているので、数字は変わらない
 */
export async function clearViews(
  pool: pg.Pool,
  admin: KafkaJS.Admin,
  groupId: string,
): Promise<void> {
  // 記録がなければ先頭から読むので、記録を消すことが、先頭に戻すことになる
  await admin.deleteGroups([groupId]).catch((error: KafkaJS.KafkaJSDeleteGroupsError) => {
    const code = error.groups?.[0]?.error?.code;
    if (code === NON_EMPTY_GROUP) throw new ViewUpdaterRunningError();
    if (code !== GROUP_ID_NOT_FOUND) throw error;
  });
  await pool.query('TRUNCATE available_seat_counts, sales_totals, processed_messages');
}
