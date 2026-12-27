#!/usr/bin/env bash
# 同時接続数と席の選び方を変えて、購入者1万人分の負荷テストを行う。
# 使い方: scripts/experiment-day6.sh [繰り返す回数（初期値3）]
# 専用の環境（ddia-ticketing-day6）を作り、終わったら消す。起動中のAPIのデータには影響しない。
# 同じマシンで別の処理が動いていると、数字が変わる。
#
# 条件は環境変数で変えられる。
#   列の上限を変える: MAX_WAITING=200 scripts/experiment-day6.sh
#   混雑しても断らない（D10の対策前）: MAX_WAITING=1000000 scripts/experiment-day6.sh
#   条件を絞る: CONNECTIONS_LIST="400" PATTERNS="spread" scripts/experiment-day6.sh 1
set -euo pipefail
cd "$(dirname "$0")/.."

repeats=${1:-3}
connections_list=${CONNECTIONS_LIST:-50 100 200 400}
patterns=${PATTERNS:-spread popular}

export COMPOSE_PROJECT_NAME=ddia-ticketing-day6
export API_PORT=0 # 起動中のAPIとぶつからないよう、空いているポートを使う
unset PAUSE_AT

compose() { docker compose --progress quiet "$@"; }
in_api() { compose exec -T api "$@"; }

run_k6() { # 席の選び方 同時接続数 購入者数
  compose run --rm -T -e PATTERN="$1" -e CONNECTIONS="$2" -e BUYERS="$3" \
    k6 run --quiet --no-usage-report /loadtest/purchase.js
}

wait_for_views() { in_api node scripts/print-views.ts --wait >/dev/null; }

# 前の回のイベントが残ったまま消すと、作り直した表に反映されてしまうので、先にwait_for_viewsを呼ぶ
reset_data() {
  in_api node scripts/reset-db.ts >/dev/null
  in_api node scripts/add-loadtest-event.ts
}

# 測定中の負荷を約2秒ごとに記録する。CPUは1コアを使い切ると100%
sample_load() {
  local db api
  api=$(compose ps -q api)
  db=$(compose ps -q db)
  while :; do
    docker stats --no-stream --format '{{.CPUPerc}}' "$api" "$db" | tr -d '%' | paste -sd' '
    compose exec -T db psql -U ticketing -AtF' ' -c "
      SELECT 'sessions', count(*) FILTER (WHERE wait_event_type = 'Lock'),
             count(*) FILTER (WHERE wait_event = 'ClientRead' AND state <> 'idle')
        FROM pg_stat_activity WHERE datname = 'ticketing' AND pid <> pg_backend_pid()"
  done
}

summarize_load() {
  awk '$1 == "sessions" { locks += $2; client += $3; m++; next }
       { api += $1; db += $2; n++ }
       END { if (n && m) printf "  CPU（平均）: API %.0f%%、主DB %.0f%%。行ロック待ちのDB接続 %.1f本、APIからの次の命令を待つDB接続 %.1f本\n",
             api / n, db / n, locks / m, client / m }' "$1"
}

samples=$(mktemp)
results=$(mktemp)
sampler=
cleanup() {
  [ -z "$sampler" ] || kill "$sampler" 2>/dev/null || true
  rm -f "$samples" "$results"
  [ -n "${KEEP_ENVIRONMENT:-}" ] || compose down -v
}
trap cleanup EXIT

if [ -n "${KEEP_ENVIRONMENT:-}" ]; then
  compose up -d --no-build --wait
  wait_for_views
else
  compose down -v
  compose up -d --build --wait
fi

# 起動直後は遅いので、数字を捨てる回を1回入れる
reset_data
run_k6 spread 50 2000 >/dev/null
wait_for_views

for repeat in $(seq "$repeats"); do
  for connections in $connections_list; do
    for pattern in $patterns; do
      reset_data
      sample_load >"$samples" 2>/dev/null &
      sampler=$!
      result=$(run_k6 "$pattern" "$connections" 10000)
      kill "$sampler" 2>/dev/null || true
      wait "$sampler" 2>/dev/null || true
      sampler=
      echo "$result" | tee -a "$results"
      summarize_load "$samples"
      wait_for_views
      in_api node scripts/check-violations.ts | sed 's/^/  /'
      in_api node scripts/reconcile.ts | grep '^公演2' | sed 's/^/  ビューの照合: /'
    done
  done
done

printf '\n%s回の中央値\n' "$repeats"
in_api node scripts/summarize-loadtest.ts <"$results"
