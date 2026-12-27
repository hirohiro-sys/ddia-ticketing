import { setTimeout as sleep } from 'node:timers/promises';
import { createPool } from '../src/db.ts';
import { requireEnv } from '../src/env.ts';
import { createKafka, VIEW_GROUP_ID, withAdmin } from '../src/kafka.ts';
import { clearViews, ViewUpdaterRunningError } from '../src/view/rebuild.ts';

/**
 * rebuild-views.shが使う。ビュー更新プロセスを止めてから実行する。
 *
 * 強制終了されたプロセスは、Kafkaが気づくまでの約30秒間、動いている扱いになる。
 * その間は消せないので、最大60秒待つ。
 */
const WAIT_LIMIT_MS = 60_000;

const pool = createPool(requireEnv('DATABASE_URL'));
try {
  await withAdmin(createKafka(requireEnv('KAFKA_BROKERS')), async (admin) => {
    const deadline = Date.now() + WAIT_LIMIT_MS;
    for (;;) {
      try {
        return await clearViews(pool, admin, VIEW_GROUP_ID);
      } catch (error) {
        if (!(error instanceof ViewUpdaterRunningError) || Date.now() > deadline) throw error;
        await sleep(1000);
      }
    }
  });
} finally {
  await pool.end();
}
