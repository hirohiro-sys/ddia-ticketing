import { createPool } from '../src/db.ts';
import { requireEnv } from '../src/env.ts';
import { reconcile } from '../src/view/reconcile.ts';

const pool = createPool(requireEnv('DATABASE_URL'));
const results = await reconcile(pool);
await pool.end();

for (const result of results) {
  console.log(`公演${result.eventId}: ${result.matches ? '一致' : '不一致'}`);
  console.log(`  空席数: ビュー ${result.viewAvailableSeats}、集計 ${result.actualAvailableSeats}`);
  console.log(`  売上:   ビュー ${result.viewSales}、集計 ${result.actualSales}`);
}
if (results.some(({ matches }) => !matches)) process.exitCode = 1;
