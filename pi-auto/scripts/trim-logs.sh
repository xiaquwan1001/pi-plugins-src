#!/usr/bin/env bash
# trim-logs.sh —— 手动/排障入口。实现在 lib.sh 的 `pi_trim_logs`（2026-12-06 从本脚本收进去，
# 由 daemon 每天 tick 一次自动跑，不再需要单独的 systemd timer）。
#
# 用法：
#   trim-logs.sh                 # 执行；扫「本仓 logs/」+「$XDG_STATE_HOME/pi-auto/logs」
#   trim-logs.sh --dry-run       # 只打印打算做什么
#   LOG_DIR=/tmp/x trim-logs.sh  # 只处理指定目录（测试用，别拿真实日志试）
#   MAX_MB=32 KEEP_DAYS=14
#
# 为什么不用 logrotate：日志由 `tmux pipe-pane 'exec ansi-strip >> <logs>/<session>.log'` 持有
# fd 追加写（O_APPEND）。rename+create 会把写者留在旧 inode 上；这里改用「gzip 快照 → 原地截断」，
# O_APPEND 写者截断后自动从新 EOF 继续，不丢行、不需要重启会话。
#
# 判据（任一成立即轮转该文件）：1) 体量 > MAX_MB；2) 最后修改日不是今天（跨天）。
# 归档：<dir>/archive/<name>-<日期_时间>.log.gz；超 KEEP_DAYS 的归档删除。
set -uo pipefail
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=../lib.sh
. "$HERE/lib.sh"
exec pi_trim_logs "$@"
