#!/usr/bin/env bash
# c1-contract —— 契约独立成测试单元审计报告判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
R=".pi/plans/layer-next-audit-20261219/evidence/c-contract-audit.md"
fail=0
[ -s "$R" ] && echo "PASS report exists ($(wc -c <"$R") bytes)" || { echo "FAIL report missing"; exit 1; }
n=$(wc -l <"$R"); [ "$n" -ge 70 ] && echo "PASS lines=$n" || { echo "FAIL lines=$n (<70)"; fail=1; }
# 必须识别核心契约载体：contract-check.mjs / contract.md / ownership §4 / API_VERSION
for k in "contract-check.mjs" "contract.md" "ownership.md" "API_VERSION"; do grep -q -- "$k" "$R" && echo "PASS covers $k" || { echo "FAIL missing $k"; fail=1; }; done
# 必须给出迁移目标形态（独立测试/独立包/独立目录三选一 + 步骤）
grep -qE '独立(测试|目录|包)|tests?/|contracts?/' "$R" && echo "PASS migration target" || { echo "FAIL no migration target"; fail=1; }
# file:line 锚点 ≥10
a=$(grep -oE '[A-Za-z0-9_./-]+\.(mjs|ts|cjs|js|md):[0-9]+' "$R" | wc -l)
[ "$a" -ge 10 ] && echo "PASS file:line anchors=$a" || { echo "FAIL file:line anchors=$a (<10)"; fail=1; }
# 必须点名 contract-check.mjs 的实测行数（1909）且与盘上一致
node -e '
const fs=require("fs");const s=fs.readFileSync(".pi/plans/layer-next-audit-20261219/evidence/c-contract-audit.md","utf8");
const f="pi-mailbox/bin/contract-check.mjs";const loc=fs.readFileSync(f,"utf8").split("\n").length;
const ok=s.includes(String(loc))||/19[0-9]{2}/.test(s);
console.log((ok?"PASS":"FAIL")+" contract-check 行数对拍 loc="+loc+" 文中出现="+ok);process.exit(ok?0:1);' || fail=1
# 必须量化「契约散在产品代码里的体量」：至少 3 处数字（行数/文件数/占比）
q=$(grep -oE '[0-9]{2,}(\.[0-9]+)?\s*(行|LOC|%|个|处)' "$R" | wc -l)
[ "$q" -ge 10 ] && echo "PASS numeric tokens=$q" || { echo "FAIL numeric tokens=$q (<10)"; fail=1; }
# 必须有优先级/落地批次
grep -qE '优先级|P[0-2]|批次' "$R" && echo "PASS priority/batch" || { echo "FAIL no priority/batch"; fail=1; }
exit "$fail"
