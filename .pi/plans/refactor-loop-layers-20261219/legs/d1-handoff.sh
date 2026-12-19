#!/usr/bin/env bash
# d1-handoff —— pi-agent-handoff 扩展装配拆 parts 判据（入口只留装配；源码文本用例/契约读取面同步）
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
fail=0
n=$(ls pi-agent-handoff/extensions/parts/*.ts 2>/dev/null | wc -l); [ "$n" -ge 2 ] && echo "PASS extensions/parts/*.ts 模块数=$n (>=2)" || { echo "FAIL parts 模块数=$n (<2)"; fail=1; }
l=$(wc -l < pi-agent-handoff/extensions/pi-agent-handoff.ts); [ "$l" -le 220 ] && echo "PASS 入口行数=$l (<=220)" || { echo "FAIL 入口仍 $l 行 (>220)"; fail=1; }
grep -q 'export default' pi-agent-handoff/extensions/pi-agent-handoff.ts && echo "PASS 入口 default export 保留" || { echo "FAIL 入口 default export 丢失"; fail=1; }
grep -q '\./parts/' pi-agent-handoff/extensions/pi-agent-handoff.ts && echo "PASS 入口装配 parts" || { echo "FAIL 入口未装配 parts"; fail=1; }
# 依赖入口源码文本的用例 / 契约读取面必须同步到 parts（不得删判据）
grep -q 'parts' pi-agent-handoff/test/handoff-api.test.mjs && echo "PASS handoff-api 用例读取面同步" || { echo "FAIL handoff-api 用例仍只读旧入口"; fail=1; }
grep -q 'parts' pi-agent-handoff/test/support.test.mjs && echo "PASS support 用例读取面同步" || { echo "FAIL support 用例仍只读旧入口"; fail=1; }
grep -q 'extensions/parts' tests/contracts/contract-check.mjs && echo "PASS contract C14/C15 读取面同步" || { echo "FAIL contract-check 未同步 parts"; fail=1; }
o=$(timeout -k 10 300 npm test -w pi-agent-handoff 2>&1 | tail -12); prc=${PIPESTATUS[0]}
echo "== pi-agent-handoff rc=$prc"; echo "$o" | grep -E "^ℹ (tests|pass|fail)" | tr '\n' ' '; echo
[ "$prc" -eq 0 ] || { echo "FAIL npm test -w pi-agent-handoff"; fail=1; }
echo "$o" | grep -qE "^ℹ fail 0$" && echo "PASS pi-agent-handoff fail=0" || { echo "FAIL pi-agent-handoff fail!=0"; fail=1; }
exit "$fail"
