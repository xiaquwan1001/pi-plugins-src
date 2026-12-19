#!/usr/bin/env bash
# b1-auto —— pi-auto 拆分为 pi-auto-core(L1) + pi-auto-timer / pi-auto-bg (L2) 判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
fail=0
for d in pi-auto-core pi-auto-timer pi-auto-bg; do
  [ -f "$d/package.json" ] && echo "PASS $d/package.json" || { echo "FAIL missing $d/package.json"; fail=1; }
  node -e 'const w=require("./package.json").workspaces||[];process.exit(w.includes("'$d'")?0:1)' && echo "PASS workspace 含 $d" || { echo "FAIL workspace 缺 $d"; fail=1; }
  grep -q -- "$d" registry.tsv && echo "PASS registry.tsv 含 $d" || { echo "FAIL registry.tsv 缺 $d"; fail=1; }
  node -e 'const c=require("./pi-plugins-ecosystem/catalog.json");process.exit((c.packages||[]).some(p=>p.dir==="'$d'")?0:1)' && echo "PASS catalog 含 $d" || { echo "FAIL catalog 缺 $d"; fail=1; }
done
# 新 L2 包有 extension 与 pi 字段；core 是 L1（无 pi.extensions，exports 指向 mjs）
node -e 'const p=require("./pi-auto-timer/package.json");process.exit(p.pi&&p.pi.extensions&&p.pi.extensions.length?0:1)' && echo "PASS pi-auto-timer 有 pi.extensions" || { echo "FAIL pi-auto-timer 无 pi.extensions"; fail=1; }
node -e 'const p=require("./pi-auto-bg/package.json");process.exit(p.pi&&p.pi.extensions&&p.pi.extensions.length?0:1)' && echo "PASS pi-auto-bg 有 pi.extensions" || { echo "FAIL pi-auto-bg 无 pi.extensions"; fail=1; }
node -e 'const p=require("./pi-auto-core/package.json");process.exit(!(p.pi&&p.pi.extensions)?0:1)' && echo "PASS pi-auto-core 是 L1 非扩展" || { echo "FAIL pi-auto-core 不该是扩展"; fail=1; }
# 旧位置已迁出（timer/bg 单元目录从 pi-auto 移除）
[ ! -d pi-auto/src/units/timer ] && echo "PASS pi-auto 不再有 units/timer" || { echo "FAIL pi-auto 仍有 units/timer"; fail=1; }
[ ! -d pi-auto/src/units/bg ] && echo "PASS pi-auto 不再有 units/bg" || { echo "FAIL pi-auto 仍有 units/bg"; fail=1; }
# 工具名归属迁到新包（registration.tsv 行）
awk -F'\t' '$0 ~ /auto_timer/ && $1=="pi-auto-timer"{f=1} END{exit f?0:1}' .pi/responsibility/registration.tsv && echo "PASS registration auto_timer→pi-auto-timer" || { echo "FAIL registration auto_timer 未迁"; fail=1; }
awk -F'\t' '$0 ~ /auto_bg/ && $1=="pi-auto-bg"{f=1} END{exit f?0:1}' .pi/responsibility/registration.tsv && echo "PASS registration auto_bg→pi-auto-bg" || { echo "FAIL registration auto_bg 未迁"; fail=1; }
# ownership §2 状态根登记新写方
grep -q "pi-auto-timer" docs/ownership.md && echo "PASS ownership 提及 pi-auto-timer" || { echo "FAIL ownership 未登记 pi-auto-timer"; fail=1; }
grep -q "pi-auto-bg" docs/ownership.md && echo "PASS ownership 提及 pi-auto-bg" || { echo "FAIL ownership 未登记 pi-auto-bg"; fail=1; }
grep -q "pi-auto-core" docs/capabilities.md && echo "PASS capabilities 登记 pi-auto-core" || { echo "FAIL capabilities 未登记 pi-auto-core"; fail=1; }
# 边界腿 + 契约 + 用例
node tools/boundary-gates.mjs g1 >/dev/null 2>&1 && echo "PASS boundary g1" || { echo "FAIL boundary g1"; fail=1; }
node tools/boundary-gates.mjs g2 >/dev/null 2>&1 && echo "PASS boundary g2" || { echo "FAIL boundary g2"; fail=1; }
node tools/boundary-gates.mjs g4 >/dev/null 2>&1 && echo "PASS boundary g4" || { echo "FAIL boundary g4"; fail=1; }
node tools/boundary-gates.mjs g5 >/dev/null 2>&1 && echo "PASS boundary g5" || { echo "FAIL boundary g5"; fail=1; }
for p in pi-auto pi-auto-core pi-auto-timer pi-auto-bg; do
  o=$(timeout -k 10 300 npm test -w "$p" 2>&1 | tail -8); prc=${PIPESTATUS[0]}
  echo "== $p rc=$prc"; echo "$o" | grep -E "^ℹ (tests|pass|fail)" | tr '\n' ' '; echo
  [ "$prc" -eq 0 ] || { echo "FAIL npm test -w $p"; fail=1; }
done
outv=$(timeout -k 10 300 bash tools/verify.sh 2>&1 | tail -3); echo "$outv"
echo "$outv" | grep -q "fail=0" && echo "PASS verify.sh fail=0" || { echo "FAIL verify.sh"; fail=1; }
exit "$fail"
