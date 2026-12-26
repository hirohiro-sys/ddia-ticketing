INSERT INTO events (id, name) VALUES (1, 'サンプル公演');

INSERT INTO seats (event_id, seat_number, price)
SELECT 1, n, CASE WHEN n <= 20 THEN 12000 ELSE 8000 END
FROM generate_series(1, 100) AS n;
