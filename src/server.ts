import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { createPool, DB_POOL_SIZE } from './db.ts';
import { positiveNumberEnv, requireEnv } from './env.ts';
import { holdProtected } from './hold/protected.ts';

const holdSeconds = positiveNumberEnv('HOLD_SECONDS', 600);
const pool = createPool(requireEnv('DATABASE_URL'));
pool.on('error', (error) => console.error('待機中のDB接続でエラーが発生しました', error));

const app = createApp(pool, { hold: holdProtected, holdSeconds });
const server = serve({ fetch: app.fetch, port: 3000 }, ({ port }) => {
  console.log(
    `APIを起動しました（ポート${port}、DB接続は最大${DB_POOL_SIZE}本、仮押さえは${holdSeconds}秒）`,
  );
});

process.once('SIGTERM', () => {
  server.close(() => void pool.end());
});
