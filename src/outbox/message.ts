import { z } from 'zod';

const eventId = z.int();
const orderId = z.string();
const seatNumbers = z.array(z.int()).min(1);

/**
 * Kafkaへ送るイベントの種類と内容。変化した内容だけを書く。
 * eventIdは公演のIDで、イベントを見分けるIDはmessageIdと呼ぶ。
 */
const changeSchema = z.discriminatedUnion('type', [
  /** 公演の席を登録した。空席数ビューの初期値になる */
  z.object({
    type: z.literal('seats_registered'),
    payload: z.object({ eventId, seatCount: z.int() }),
  }),
  /** 席が埋まった */
  z.object({
    type: z.literal('seats_taken'),
    payload: z.object({ eventId, orderId, seatNumbers }),
  }),
  /** 席が空いた */
  z.object({
    type: z.literal('seats_released'),
    payload: z.object({ eventId, orderId, seatNumbers }),
  }),
  /** 購入が確定した。amountは合計金額 */
  z.object({
    type: z.literal('order_confirmed'),
    payload: z.object({ eventId, orderId, amount: z.int() }),
  }),
]);

export const messageSchema = z.intersection(z.object({ messageId: z.uuid() }), changeSchema);

export type Change = z.infer<typeof changeSchema>;
export type Message = z.infer<typeof messageSchema>;
