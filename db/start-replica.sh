#!/usr/bin/env bash
# 主DBの内容を丸ごと写してから、読み取り用DBとして起動する。
# 起動のたびに写し直すので、長く止まっていても、主DBを作り直した後でも、そのまま使える。
set -euo pipefail

mkdir -p "$PGDATA"
find "$PGDATA" -mindepth 1 -delete
# --write-recovery-confを付けると、起動後も主DBの変更を受け取り続ける
pg_basebackup --pgdata="$PGDATA" --write-recovery-conf --checkpoint=fast
chmod 700 "$PGDATA"

# 起動オプションで渡すと後から変えられないので、設定ファイルに書く
echo "recovery_min_apply_delay = '${REPLICA_DELAY_SECONDS}s'" >> "$PGDATA/postgresql.conf"
exec postgres
