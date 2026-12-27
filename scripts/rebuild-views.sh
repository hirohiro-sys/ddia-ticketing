#!/usr/bin/env bash
# 空席数と売上のビューを空にし、Kafkaに残っているイベントから作り直す。
# 実行中も購入はできるが、終わるまでビューの数字は途中のものになる。
set -euo pipefail
cd "$(dirname "$0")/.."

in_api() { docker compose exec -T api "$@"; }

before=$(in_api node scripts/print-views.ts)

echo 'ビュー更新プロセスを止めます'
# 途中で失敗しても、ビュー更新プロセスは動いている状態に戻す
trap 'docker compose start view-updater >/dev/null 2>&1' EXIT
docker compose stop view-updater >/dev/null 2>&1

echo 'ビューと処理済みの記録を消し、読み取り位置を先頭に戻します'
in_api node scripts/clear-views.ts

echo 'ビュー更新プロセスを再開し、イベントをすべて反映し終えるまで待ちます'
docker compose start view-updater >/dev/null 2>&1
after=$(in_api node scripts/print-views.ts --wait)

printf '\n消す前:\n%s\n作り直した後:\n%s\n' "$before" "$after"
if [ "$before" = "$after" ]; then
  echo '=> 消す前と同じ内容です'
else
  echo '=> 消す前と違います（消す前のビューがずれていたか、途中で購入などがありました）'
fi

printf '\n注文データとの照合:\n'
in_api node scripts/reconcile.ts
