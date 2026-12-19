#!/usr/bin/env bash
# a1-contract —— 契约 gate/快照/文档外置判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
fail=0
for f in tests/contracts/contract-check.mjs tests/contracts/contract-c29.mjs tests/contracts/core-exports.snapshot.txt docs/contract-mailbox.md; do
  [ -e "$f" ] && echo "PASS exists $f" || { echo "FAIL missing $f"; fail=1; }
done
[ ! -e pi-mailbox/bin/contract-check.mjs ] && echo "PASS pi-mailbox/bin/contract-check.mjs 已移出" || { echo "FAIL 仍存在 pi-mailbox/bin/contract-check.mjs"; fail=1; }
[ ! -e pi-mailbox/contract.md ] && echo "PASS pi-mailbox/contract.md 已移出" || { echo "FAIL 仍存在 pi-mailbox/contract.md"; fail=1; }
# 入口/门禁指向新路径（不得残留旧路径引用；CHANGELOG/archive/历史报告除外）
stale=$(grep -rn "pi-mailbox/bin/contract-check\|pi-mailbox/contract.md\|pi-mailbox/bin/contract-c29\|pi-mailbox/bin/core-exports.snapshot" tools scripts build.py package.json .pi/responsibility/registration.tsv pi-mailbox/package.json pi-mailbox/README.md README.md docs/ownership.md docs/capabilities.md pi-mailbox/test 2>/dev/null | grep -v "CHANGELOG" | wc -l)
[ "$stale" -eq 0 ] && echo "PASS 无旧路径残留引用" || { echo "FAIL 旧路径残留 $stale 处"; grep -rn "pi-mailbox/bin/contract-check\|pi-mailbox/contract.md" tools scripts build.py package.json .pi/responsibility/registration.tsv pi-mailbox/package.json 2>/dev/null | head -5; fail=1; }
# 契约门逐字等价
out=$(timeout -k 10 300 node tests/contracts/contract-check.mjs 2>&1 | tail -3)
echo "$out"
echo "$out" | grep -qE "SUMMARY pass=[0-9]+ fail=0" && echo "PASS contract SUMMARY fail=0" || { echo "FAIL contract gate"; fail=1; }
# 发布 tarball 不再带 1909 行契约 gate
pk=$(timeout -k 10 120 npm pack --dry-run -w pi-mailbox 2>&1)
echo "$pk" | grep -q "contract-check" && { echo "FAIL pi-mailbox tarball 仍含 contract-check"; fail=1; } || echo "PASS pi-mailbox tarball 不含 contract-check"
echo "$pk" | grep -q "contract.md" && { echo "FAIL pi-mailbox tarball 仍含 contract.md"; fail=1; } || echo "PASS pi-mailbox tarball 不含 contract.md"
# 全仓门
outv=$(timeout -k 10 300 bash tools/verify.sh 2>&1 | tail -3); echo "$outv"
echo "$outv" | grep -q "fail=0" && echo "PASS verify.sh fail=0" || { echo "FAIL verify.sh"; fail=1; }
exit "$fail"
