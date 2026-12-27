#!/usr/bin/env bash
# Kafka、送信プロセス、ビュー更新プロセスを途中で強制終了し、再開後にビューが注文と一致するかを調べる。
# 専用の環境（ddia-ticketing-day4）を作り、終わったら消す。起動中のAPIのデータには影響しない。
set -euo pipefail
cd "$(dirname "$0")/.."

export COMPOSE_PROJECT_NAME=ddia-ticketing-day4
export API_PORT=0 # 起動中のAPIとぶつからないよう、空いているポートを使う
unset PAUSE_AT

compose() { docker compose "$@" 2>/dev/null; }
in_api() { compose exec -T api "$@"; }
sql() { compose exec -T db psql -U ticketing -At -c "$1"; }
now() { sql 'SELECT extract(epoch FROM clock_timestamp())'; }

# すべてのイベントを反映し終えるまで待ち、照合する
wait_and_reconcile() {
  in_api node scripts/print-views.ts --wait >/dev/null
  in_api node scripts/day4-client.ts counts
  in_api node scripts/reconcile.ts | sed 's/^/  /'
}

# 指定した停止点で止まるように、プロセスを起動し直す
start_with_pause() {
  PAUSE_AT=$2 compose up -d --no-deps "$1"
}

# 停止点に着くまで待ち、強制終了する
kill_at_pause() {
  for _ in $(seq 60); do
    if compose logs "$1" | grep -q "停止点 $2 "; then
      echo "  $1を、停止点 $2 で強制終了"
      compose kill "$1"
      return
    fi
    sleep 1
  done
  echo "$1が、停止点 $2 に着きませんでした" >&2
  exit 1
}

trap 'compose down -v' EXIT
compose down -v
docker compose up -d --build --wait >/dev/null 2>&1
in_api npm run db:reset >/dev/null

echo '準備: 何も止めずに購入する'
in_api node scripts/day4-client.ts buy 1 20
wait_and_reconcile

printf '\n1. Kafkaを強制終了している間に購入する\n'
compose kill kafka
in_api node scripts/day4-client.ts buy 21 40
sleep 10
in_api node scripts/day4-client.ts counts --no-kafka
in_api node scripts/reconcile.ts | sed 's/^/  /' || true
unsent_before=$(sql 'SELECT max(position) FROM outbox WHERE sent_at IS NOT NULL')
started=$(now)
echo '  Kafkaを再開'
compose start kafka
wait_and_reconcile
sql "SELECT format('  再開の操作から、最初の送信まで%s秒、すべて反映し終えるまで%s秒',
                   round((extract(epoch FROM min(sent_at)) - $started)::numeric, 1),
                   round((extract(epoch FROM (SELECT max(processed_at) FROM processed_messages)) - $started)::numeric, 1))
       FROM outbox WHERE position > $unsent_before"

printf '\n2. 送信プロセスを「送信後、送信済みにする前」で強制終了する\n'
start_with_pause publisher after-send
in_api node scripts/day4-client.ts buy 41 41
kill_at_pause publisher after-send
in_api node scripts/day4-client.ts counts
echo '  再開'
compose up -d --no-deps publisher
wait_and_reconcile

printf '\n3. ビュー更新プロセスを「DBへの保存後、読み取り位置を進める前」で強制終了する\n'
start_with_pause view-updater after-apply
in_api node scripts/day4-client.ts buy 42 42
kill_at_pause view-updater after-apply
in_api node scripts/day4-client.ts counts
started=$(now)
echo '  再開'
compose up -d --no-deps view-updater
wait_and_reconcile
echo "  再開の操作から、すべて反映し終えるまで約$(sql "SELECT round((extract(epoch FROM clock_timestamp()) - $started)::numeric)")秒"

printf '\n4. ビューを空にして、イベントから作り直す\n'
started=$(now)
scripts/rebuild-views.sh | sed 's/^/  /'
echo "  全体で約$(sql "SELECT round((extract(epoch FROM clock_timestamp()) - $started)::numeric)")秒"
