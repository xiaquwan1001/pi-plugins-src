#!/usr/bin/env bash
# b1-mailbox —— pi-mailbox delivery.ts 拆 plan/drain + barrel 兼容判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
fail=0
[ -f pi-mailbox/src/delivery/plan.ts ] && echo "PASS delivery/plan.ts 存在" || { echo "FAIL missing delivery/plan.ts"; fail=1; }
[ -f pi-mailbox/src/delivery/drain.ts ] && echo "PASS delivery/drain.ts 存在" || { echo "FAIL missing delivery/drain.ts"; fail=1; }
n=$(ls pi-mailbox/src/delivery/*.ts 2>/dev/null | wc -l); [ "$n" -ge 2 ] && echo "PASS delivery/*.ts 模块数=$n (>=2)" || { echo "FAIL delivery 模块数=$n (<2)"; fail=1; }
l=$(wc -l < pi-mailbox/src/delivery.ts); [ "$l" -le 160 ] && echo "PASS delivery.ts barrel 行数=$l (<=160)" || { echo "FAIL delivery.ts 仍 $l 行 (>160)"; fail=1; }
grep -q 'export function planDelivery' pi-mailbox/src/delivery/plan.ts && echo "PASS plan.ts 含 planDelivery" || { echo "FAIL plan.ts 缺 planDelivery"; fail=1; }
grep -q 'export async function drainInbox\|export function drainInbox' pi-mailbox/src/delivery/drain.ts && echo "PASS drain.ts 含 drainInbox" || { echo "FAIL drain.ts 缺 drainInbox"; fail=1; }
grep -q './delivery/plan.ts' pi-mailbox/src/delivery.ts && echo "PASS barrel 转出 plan.ts" || { echo "FAIL barrel 未转出 plan.ts"; fail=1; }
grep -q './delivery/drain.ts' pi-mailbox/src/delivery.ts && echo "PASS barrel 转出 drain.ts" || { echo "FAIL barrel 未转出 drain.ts"; fail=1; }
o=$(timeout -k 10 300 npm test -w pi-mailbox 2>&1 | tail -12); prc=${PIPESTATUS[0]}
echo "== pi-mailbox rc=$prc"; echo "$o" | grep -E "^ℹ (tests|pass|fail)" | tr '\n' ' '; echo
[ "$prc" -eq 0 ] || { echo "FAIL npm test -w pi-mailbox"; fail=1; }
echo "$o" | grep -qE "^ℹ fail 0$" && echo "PASS pi-mailbox fail=0" || { echo "FAIL pi-mailbox fail!=0"; fail=1; }
exit "$fail"
