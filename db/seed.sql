INSERT INTO events (id, name) VALUES (1, 'サンプル公演');

INSERT INTO seats (event_id, seat_number, price)
SELECT 1, n, CASE WHEN n <= 20 THEN 12000 ELSE 8000 END
FROM generate_series(1, 100) AS n;

-- 空席数ビューの初期値になるイベント
INSERT INTO outbox (type, key, payload)
SELECT 'seats_registered', event_id::text,
       jsonb_build_object('eventId', event_id, 'seatCount', count(*))
FROM seats
GROUP BY event_id;
