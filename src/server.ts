import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { createPool, DB_POOL_SIZE } from './db.ts';
import { positiveNumberEnv, requireEnv } from './env.ts';
import { holdProtected } from './hold/protected.ts';
import { applyPayment } from './payment/protected.ts';

const holdDuration = {
  paymentSeconds: positiveNumberEnv('PAYMENT_SECONDS', 600),
  graceSeconds: positiveNumberEnv('GRACE_SECONDS', 300),
};
const maxWaiting = positiveNumberEnv('MAX_WAITING', 2000);
const dbPoolSize = positiveNumberEnv('DB_POOL_SIZE', DB_POOL_SIZE);
const pool = createPool(requireEnv('DATABASE_URL'), dbPoolSize);
const replicaPool = createPool(requireEnv('REPLICA_DATABASE_URL'));
pool.on('error', (error) => console.error('待機中のDB接続でエラーが発生しました', error));
replicaPool.on('error', (error) =>
  console.error('読み取り用DBの待機中の接続でエラーが発生しました', error),
);

const app = createApp(pool, {
  replicaPool,
  hold: holdProtected,
  holdDuration,
  applyPayment,
  maxWaiting,
});
// 初期値の約6秒では、APIが接続を閉じる瞬間に次の申し込みが届き、応答なしで切れることがある
const serverOptions = { keepAliveTimeout: 65_000 };
const server = serve({ fetch: app.fetch, port: 3000, serverOptions }, ({ port }) => {
  console.log(
    `APIを起動しました（ポート${port}、DB接続は最大${dbPoolSize}本、待てるのは${maxWaiting}件まで、支払い期限は${holdDuration.paymentSeconds}秒、猶予は${holdDuration.graceSeconds}秒）`,
  );
});

process.once('SIGTERM', () => {
  server.close(() => {
    void pool.end();
    void replicaPool.end();
  });
});
