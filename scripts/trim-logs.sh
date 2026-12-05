#!/usr/bin/env bash
# trim-logs.sh —— pi-auto 日志轮转/回收（2026-12-05 建；此前 logs/ 只增不减，已到 245 MB）
#
# 为什么不用 logrotate：日志由 `tmux pipe-pane 'exec ansi-strip >> <logs>/<session>.log'` 持有
# fd 追加写（O_APPEND）。rename+create 会把写者留在旧 inode 上；这里改用「gzip 快照 → 原地截断」，
# O_APPEND 写者截断后自动从新 EOF 继续，不丢行、不需要重启会话（窗口 = gzip 与截断之间几毫秒）。
#
# 用法：
#   trim-logs.sh                 # 执行；默认扫「仓内 logs/」+「$XDG_STATE_HOME/pi-auto/logs」
#   trim-logs.sh --dry-run       # 只打印打算做什么
#   LOG_DIR=/tmp/x trim-logs.sh  # 只处理指定目录（测试用，别拿真实日志试）
#   MAX_MB=32 KEEP_DAYS=14
#
# 判据（任一成立即轮转该文件）：1) 体量 > MAX_MB；2) 最后修改日不是今天（跨天）。
# 归档：<dir>/archive/<name>-<日期_时间>.log.gz；超 KEEP_DAYS 的归档删除，archive 里未压缩的
# .log 顺手 gzip。退出码：0 正常（含无日志目录）；2 用法错误。
set -uo pipefail
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
MAX_MB="${MAX_MB:-32}"
KEEP_DAYS="${KEEP_DAYS:-14}"
DRY=0
[ "${1:-}" = "--dry-run" ] && DRY=1

if [ -n "${LOG_DIR:-}" ]; then
  DIRS=("$LOG_DIR")
else
  DIRS=("$HERE/logs" "${XDG_STATE_HOME:-$HOME/.local/state}/pi-auto/logs")
fi

today="$(date +%F)"
stamp="$(date +%F_%H%M%S)"
mb() { echo $(( $(stat -c %s "$1" 2>/dev/null || echo 0) / 1024 / 1024 )); }
run() { if [ "$DRY" = 1 ]; then echo "[dry] $*"; else eval "$*"; fi; }

rotated=0
for DIR in "${DIRS[@]}"; do
  [ -d "$DIR" ] || continue
  ARCHIVE="$DIR/archive"
  run "mkdir -p '$ARCHIVE'"

  while IFS= read -r -d '' f; do
    size_mb="$(mb "$f")"
    mday="$(date -r "$f" +%F)"
    if [ "$size_mb" -lt "$MAX_MB" ] && [ "$mday" = "$today" ]; then continue; fi
    dest="$ARCHIVE/$(basename "$f" .log)-$stamp.log.gz"
    echo "[trim] $(basename "$f") ${size_mb}MB last=$mday → $(basename "$dest")"
    run "gzip -9 -c '$f' > '$dest' && : > '$f'"
    rotated=$((rotated+1))
  done < <(find "$DIR" -maxdepth 1 -type f -name '*.log' -print0)

  # 过期归档清理
  find "$ARCHIVE" -maxdepth 1 -type f \( -name '*.log.gz' -o -name '*.log' \) -mtime +"$KEEP_DAYS" -print0 2>/dev/null |
    while IFS= read -r -d '' f; do echo "[trim] 删除过期归档 $(basename "$f")"; run "rm -f '$f'"; done
  # archive 里未压缩的历史件顺手压掉
  find "$ARCHIVE" -maxdepth 1 -type f -name '*.log' -mtime +1 -print0 2>/dev/null |
    while IFS= read -r -d '' f; do echo "[trim] gzip $(basename "$f")"; run "gzip -9 -f '$f'"; done

  echo "[trim] $DIR 占用 $(du -sh "$DIR" 2>/dev/null | cut -f1)"
done
echo "[trim] 轮转 $rotated 个活动日志"
