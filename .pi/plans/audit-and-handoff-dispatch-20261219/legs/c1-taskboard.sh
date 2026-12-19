#!/usr/bin/env bash
# c1-taskboard —— schema v4 检查点 + progress --checkpoints + brief active[] 暴露进度/失败事实
set -u
HERE=$(cd -- "$(dirname -- "$0")/.." && pwd)
ROOT=${ROOT:-$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || (cd -- "$HERE/../../.." && pwd))}
cd "$ROOT/pi-taskboard" || exit 1
npm run validate >/tmp/c1-validate.log 2>&1 || { tail -60 /tmp/c1-validate.log; exit 1; }
fail=0
grep -q 'checkpoints_json' src/db.mjs || { echo 'db.mjs 缺 checkpoints_json'; fail=1; }
grep -q 'checkpoints' src/core/board.mjs || { echo 'board.mjs brief 未暴露 checkpoints'; fail=1; }
grep -q 'progress_note\|progressNote' src/core/board.mjs || { echo 'board.mjs brief 未暴露 progress_note'; fail=1; }
grep -q 'checkpoints' src/core/tasks-write.mjs || { echo 'tasks-write 缺 checkpoints 写口'; fail=1; }
[ "$fail" -eq 0 ] || exit 1
echo "PASS C1: pi-taskboard validate 绿且检查点/brief 字段齐全"
