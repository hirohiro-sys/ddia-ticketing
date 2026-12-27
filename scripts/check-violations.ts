import { createPool, readSql } from '../src/db.ts';
import { requireEnv } from '../src/env.ts';

/** 二重販売の席と、4枚を超えて持つ人を数える。1件でもあれば、終了コードを1にする。 */
type Violations = { doubleSoldSeats: number; buyersOverLimit: number; activeOrders: number };

const pool = createPool(requireEnv('DATABASE_URL'));
const { rows } = await pool.query<Violations>(await readSql('check-violations.sql'));
await pool.end();

const { doubleSoldSeats, buyersOverLimit, activeOrders } = rows[0]!;
console.log(
  `有効な注文 ${activeOrders}件、二重販売の席 ${doubleSoldSeats}席、4枚を超えて持つ人 ${buyersOverLimit}人`,
);
if (doubleSoldSeats > 0 || buyersOverLimit > 0) process.exitCode = 1;
