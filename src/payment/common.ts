import type pg from 'pg';

export type PaymentNotification = {
  /** 決済会社が通知ごとに付けるID。同じIDの通知は再送とみなす。 */
  notificationId: string;
  orderId: string;
  /** 決済会社の時計で見た、支払いの完了時刻（ISO 8601） */
  paidAt: string;
};

export type PaymentResult = 'confirmed' | 'refunded';

/** 決済通知を1件処理し、購入の確定か返金扱いのどちらかに決める。 */
export type ApplyPayment = (
  pool: pg.Pool,
  notification: PaymentNotification,
) => Promise<PaymentResult>;

export type PaymentRejectionReason = 'order_not_found' | 'notification_id_reused';

/** 通知そのものを受け付けられないときに投げる。トランザクションはロールバックされる。 */
export class PaymentRejected extends Error {
  readonly reason: PaymentRejectionReason;

  constructor(reason: PaymentRejectionReason) {
    super(reason);
    this.reason = reason;
  }
}
