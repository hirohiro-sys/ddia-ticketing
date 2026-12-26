DROP TABLE IF EXISTS seats, orders, event_buyers, events;

CREATE TABLE events (
  id   integer PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE orders (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id   integer NOT NULL REFERENCES events (id),
  buyer_id   text NOT NULL,
  status     text NOT NULL CHECK (status IN ('confirmed')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX orders_event_buyer_idx ON orders (event_id, buyer_id);

CREATE TABLE seats (
  event_id    integer NOT NULL REFERENCES events (id),
  seat_number integer NOT NULL,
  price       integer NOT NULL CHECK (price >= 0),
  status      text NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'sold')),
  order_id    bigint REFERENCES orders (id),
  PRIMARY KEY (event_id, seat_number),
  CHECK ((status = 'sold') = (order_id IS NOT NULL))
);

CREATE INDEX seats_order_idx ON seats (order_id);

-- 枚数制限を守るために、購入者×公演の単位でロックする行
CREATE TABLE event_buyers (
  event_id integer NOT NULL REFERENCES events (id),
  buyer_id text NOT NULL,
  PRIMARY KEY (event_id, buyer_id)
);
