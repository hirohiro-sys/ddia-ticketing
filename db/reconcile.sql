-- 公演ごとに、ビューの数字と、席・注文から数え直した数字を比べる。
-- 「空席」は、statusがavailableの席。猶予が終わっていても、解放前の席は数えない。
-- 送信待ちや処理待ちのイベントがある間は、一致しないことがある。
SELECT events.id                                   AS "eventId",
       available_seat_counts.available_seats       AS "viewAvailableSeats",
       actual.available_seats::int                 AS "actualAvailableSeats",
       sales_totals.amount::float8                 AS "viewSales",
       actual.sales::float8                        AS "actualSales",
       (available_seat_counts.available_seats IS NOT DISTINCT FROM actual.available_seats
        AND sales_totals.amount IS NOT DISTINCT FROM actual.sales) AS matches
  FROM events
  LEFT JOIN available_seat_counts ON available_seat_counts.event_id = events.id
  LEFT JOIN sales_totals ON sales_totals.event_id = events.id
 CROSS JOIN LATERAL (
   SELECT (SELECT count(*) FROM seats
            WHERE seats.event_id = events.id AND seats.status = 'available') AS available_seats,
          (SELECT coalesce(sum(seats.price), 0)
             FROM orders
             JOIN seats ON seats.event_id = orders.event_id
                       AND seats.seat_number = ANY(orders.seat_numbers)
            WHERE orders.event_id = events.id AND orders.status = 'confirmed') AS sales
 ) AS actual
 ORDER BY events.id;
