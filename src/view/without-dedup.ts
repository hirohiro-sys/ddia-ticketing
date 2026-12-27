import { withTransaction } from '../db.ts';
import { updateViews, type ApplyMessage } from './apply.ts';

/** 【比較用】重複対策がない反映処理。同じイベントが2回届くと、2回反映する。 */
export const applyMessageWithoutDedup: ApplyMessage = (pool, message) =>
  withTransaction(pool, (client) => updateViews(client, message));
