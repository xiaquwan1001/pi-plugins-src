#!/usr/bin/env bash
# c1-splits —— 包内功能模块拆分判据（taskboard core/boot、web-search keyring、integrity guard-utils）
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
fail=0
# taskboard core 子模块 + barrel
n=$(ls pi-taskboard/src/core/*.mjs 2>/dev/null | wc -l)
[ "$n" -ge 3 ] && echo "PASS pi-taskboard/src/core/*.mjs 模块数=$n (>=3)" || { echo "FAIL core 子模块数=$n (<3)"; fail=1; }
corel=$(wc -l < pi-taskboard/src/core.mjs); [ "$corel" -le 130 ] && echo "PASS core.mjs barrel 行数=$corel (<=130)" || { echo "FAIL core.mjs 仍 $corel 行 (>130)"; fail=1; }
# taskboard boot 子模块 + barrel
b=$(ls pi-taskboard/src/boot/*.mjs 2>/dev/null | wc -l)
[ "$b" -ge 2 ] && echo "PASS pi-taskboard/src/boot/*.mjs 模块数=$b (>=2)" || { echo "FAIL boot 子模块数=$b (<2)"; fail=1; }
bootl=$(wc -l < pi-taskboard/src/boot.mjs); [ "$bootl" -le 260 ] && echo "PASS boot.mjs barrel 行数=$bootl (<=260)" || { echo "FAIL boot.mjs 仍 $bootl 行 (>260)"; fail=1; }
# web-search keyring 子模块
[ -e web-search/src/keyring.ts ] && echo "PASS web-search/src/keyring.ts 存在" || { echo "FAIL missing web-search/src/keyring.ts"; fail=1; }
# integrity guard-utils
[ -e pi-session-integrity/src/guard-utils.mjs ] && echo "PASS guard-utils.mjs 存在" || { echo "FAIL missing guard-utils.mjs"; fail=1; }
# 包用例
for p in pi-taskboard web-search pi-session-integrity; do
  o=$(timeout -k 10 300 npm test -w "$p" 2>&1 | tail -8); prc=${PIPESTATUS[0]}
  echo "== $p rc=$prc"; echo "$o" | grep -E "^ℹ (tests|pass|fail)" | tr '\n' ' '; echo
  [ "$prc" -eq 0 ] || { echo "FAIL npm test -w $p"; fail=1; }
done
outv=$(timeout -k 10 300 bash tools/verify.sh 2>&1 | tail -3); echo "$outv"
echo "$outv" | grep -q "fail=0" && echo "PASS verify.sh fail=0" || { echo "FAIL verify.sh"; fail=1; }
exit "$fail"
