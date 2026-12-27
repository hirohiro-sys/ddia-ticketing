import type pg from 'pg';
import { readSql } from '../db.ts';

export type Reconciliation = {
  eventId: number;
  viewAvailableSeats: number | null;
  actualAvailableSeats: number;
  viewSales: number | null;
  actualSales: number;
  matches: boolean;
};

/** ビューの数字と、席・注文から数え直した数字を、公演ごとに比べる。 */
export async function reconcile(pool: pg.Pool): Promise<Reconciliation[]> {
  const { rows } = await pool.query<Reconciliation>(await readSql('reconcile.sql'));
  return rows;
}
