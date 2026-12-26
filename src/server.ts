import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { createPool, DB_POOL_SIZE } from './db.ts';
import { requireEnv } from './env.ts';
import { purchaseProtected } from './purchase/protected.ts';

const pool = createPool(requireEnv('DATABASE_URL'));
pool.on('error', (error) => console.error('待機中のDB接続でエラーが発生しました', error));

const server = serve({ fetch: createApp(pool, purchaseProtected).fetch, port: 3000 }, ({ port }) => {
  console.log(`APIを起動しました（ポート${port}、DB接続は最大${DB_POOL_SIZE}本）`);
});

process.once('SIGTERM', () => {
  server.close(() => void pool.end());
});
