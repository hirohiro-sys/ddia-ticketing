-- R1（二重販売）とR2（枚数制限破り）の違反件数を、注文から数える。
-- 席の表には注文を1つしか書けず、二重販売があっても上書きされて見えないため、注文の側を数える。
WITH active_orders AS (
  SELECT * FROM orders
   WHERE status = 'confirmed' OR (status = 'held' AND hold_expires_at > clock_timestamp())
)
SELECT (SELECT count(*)::int
          FROM (SELECT FROM active_orders, unnest(seat_numbers) AS seat_number
                 GROUP BY event_id, seat_number HAVING count(*) > 1)) AS "doubleSoldSeats",
       (SELECT count(*)::int
          FROM (SELECT FROM active_orders
                 GROUP BY event_id, buyer_id HAVING sum(cardinality(seat_numbers)) > 4)) AS "buyersOverLimit",
       (SELECT count(*)::int FROM active_orders) AS "activeOrders";
