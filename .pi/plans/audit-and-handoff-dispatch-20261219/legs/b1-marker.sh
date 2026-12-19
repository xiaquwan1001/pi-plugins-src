#!/usr/bin/env bash
# b1-marker —— pi-auto marker v2 可选字段/裸 off 清自己 marker + pi-auto-bg 唤醒去日志尾
set -u
HERE=$(cd -- "$(dirname -- "$0")/.." && pwd)
ROOT=${ROOT:-$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || (cd -- "$HERE/../../.." && pwd))}
for p in pi-auto pi-auto-bg; do
  (cd "$ROOT/$p" && npm test) >/tmp/b1-$p.log 2>&1 || { echo "$p 测试红"; tail -60 /tmp/b1-$p.log; exit 1; }
done
(cd "$ROOT/pi-auto" && npm run check) >/tmp/b1-check.log 2>&1 || { tail -30 /tmp/b1-check.log; exit 1; }
fail=0
grep -q 'checkpoints' pi-auto/src/units/session/marker.ts || { echo 'marker 缺 checkpoints 可选字段'; fail=1; }
grep -q 'taskId' pi-auto/src/units/session/marker.ts || { echo 'marker 缺 taskId 可选字段'; fail=1; }
grep -qE '裸 off|清.*marker|sessionId.*clear' pi-auto/test/next-marker.test.mjs || { echo '缺裸 off 清 marker 测试'; fail=1; }
! grep -q 'slice(-800)' pi-auto-bg/src/index.ts || { echo 'bg 唤醒仍内联 slice(-800) 日志尾'; fail=1; }
[ "$fail" -eq 0 ] || exit 1
echo "PASS B1: pi-auto/pi-auto-bg 测试绿且 marker v2/去日志尾契约齐全"
