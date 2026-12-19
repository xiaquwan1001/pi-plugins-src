#!/usr/bin/env bash
# a1-handoff —— pi-agent-handoff brief/checkpoint 修复判据（包内 validate + 错句消失/契约锚点存在）
set -u
HERE=$(cd -- "$(dirname -- "$0")/.." && pwd)
ROOT=${ROOT:-$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || (cd -- "$HERE/../../.." && pwd))}
cd "$ROOT/pi-agent-handoff" || exit 1
npm run validate >/tmp/a1-validate.log 2>&1 || { tail -60 /tmp/a1-validate.log; exit 1; }
fail=0
grep -q 'checkpoints' src/brief-compose.ts || { echo '缺 checkpoints 摘要渲染'; fail=1; }
! grep -q '规划完、动手前' src/brief.ts || { echo 'pointer 仍写「规划完、动手前」'; fail=1; }
! grep -q 'plan first, read it' extensions/parts/tools.ts || { echo '工具 desc 仍写 plan first, read it'; fail=1; }
! grep -q 'next marker 仍挂着：${tb.nextMarker.next}' src/brief-compose.ts || { echo 'next marker 仍全文重复粘贴'; fail=1; }
grep -q '另有' src/brief-compose.ts || { echo '缺脏工作区截断「另有 N 项」'; fail=1; }
grep -q '卡人的项\|humanProvided' src/brief-compose.ts src/provider.ts || { echo '缺 human 并入'; fail=1; }
[ "$fail" -eq 0 ] || exit 1
echo "PASS A1: pi-agent-handoff validate 绿且契约锚点齐全"
