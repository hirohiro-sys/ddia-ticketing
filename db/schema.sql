DROP TABLE IF EXISTS seats, orders, event_buyers, events;

CREATE TABLE events (
  id   integer PRIMARY KEY,
  name text NOT NULL
);

-- 期限切れの注文も、statusは'held'のまま残る。期限切れかどうかはexpires_atで判断する
CREATE TABLE orders (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id     integer NOT NULL REFERENCES events (id),
  buyer_id     text NOT NULL,
  seat_numbers integer[] NOT NULL,
  -- 再送を見分けるキー。NULLになるのは、要求キーを使わない比較用の処理だけ
  request_key  text UNIQUE,
  status       text NOT NULL CHECK (status IN ('held')),
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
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

-- 枚数制限を守るために、購入者×公演の単位でロックする行
CREATE TABLE event_buyers (
  event_id integer NOT NULL REFERENCES events (id),
  buyer_id text NOT NULL,
  PRIMARY KEY (event_id, buyer_id)
);
