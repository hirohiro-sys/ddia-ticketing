DROP TABLE IF EXISTS payment_notifications, seats, orders, event_buyers, events;

CREATE TABLE events (
  id   integer PRIMARY KEY,
  name text NOT NULL
);

-- 支払われずに期限が過ぎた注文も、statusは'held'のまま残る。期限切れかどうかは時刻で判断する
CREATE TABLE orders (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id        integer NOT NULL REFERENCES events (id),
  buyer_id        text NOT NULL,
  seat_numbers    integer[] NOT NULL,
  -- 再送を見分けるキー。NULLになるのは、要求キーを使わない比較用の処理だけ
  request_key     text UNIQUE,
  status          text NOT NULL CHECK (status IN ('held', 'confirmed', 'refunded')),
  -- 支払いの期限。これより後に完了した支払いは返金扱いにする
  payment_due_at  timestamptz NOT NULL,
  -- 席を空ける時刻。決済通知の遅れを待つため、支払いの期限より後にする
  hold_expires_at timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (payment_due_at <= hold_expires_at)
);

CREATE INDEX orders_event_buyer_idx ON orders (event_id, buyer_id);

CREATE TABLE seats (
  event_id        integer NOT NULL REFERENCES events (id),
  seat_number     integer NOT NULL,
  price           integer NOT NULL CHECK (price >= 0),
  status          text NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'held', 'sold')),
  order_id        bigint REFERENCES orders (id),
  hold_expires_at timestamptz,
  PRIMARY KEY (event_id, seat_number),
  CHECK ((status = 'available') = (order_id IS NULL)),
  CHECK ((status = 'held') = (hold_expires_at IS NOT NULL))
);

CREATE INDEX seats_order_idx ON seats (order_id);

-- 解放プロセスが、期限切れの仮押さえを探すために使う
CREATE INDEX seats_hold_expires_idx ON seats (hold_expires_at) WHERE status = 'held';

-- 受け取った決済通知。同じ通知が再び届いたら、記録済みの結果を返す
CREATE TABLE payment_notifications (
  id          text PRIMARY KEY,
  order_id    bigint NOT NULL REFERENCES orders (id),
  paid_at     timestamptz NOT NULL,
  result      text NOT NULL CHECK (result IN ('confirmed', 'refunded')),
  received_at timestamptz NOT NULL DEFAULT now()
);

-- 枚数制限を守るために、購入者×公演の単位でロックする行
CREATE TABLE event_buyers (
  event_id integer NOT NULL REFERENCES events (id),
  buyer_id text NOT NULL,
  PRIMARY KEY (event_id, buyer_id)
);
