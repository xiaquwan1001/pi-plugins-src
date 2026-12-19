#!/usr/bin/env bash
# lane b 腿 1：L2 体量史报告判据（存在/覆盖全部 L2 包/含历史锚点/数字可核）
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
R=".pi/plans/layer-audit-20261219/evidence/l2-volume-report.md"
fail=0
[ -s "$R" ] && echo "PASS report exists ($(wc -c <"$R") bytes)" || { echo "FAIL report missing"; exit 1; }
[ "$(wc -l <"$R")" -ge 60 ] && echo "PASS report lines=$(wc -l <"$R")" || { echo "FAIL report <60 lines"; fail=1; }
# 覆盖 L2 15 包（npm 名或目录名任一命中即可）
for p in pi-auto-unattended pi-taskboard pi-mailbox pi-session-integrity pi-web-search-local pi-agent-handoff pi-peer-agent pi-file-write-guard pi-project-rules pi-session-registry pi-plugins-ecosystem pi-reload-queue pi-undo-stack pi-context-readout pi-hub-status; do
  grep -q -- "$p" "$R" && echo "PASS covers $p" || { echo "FAIL missing $p"; fail=1; }
done
# 历史锚点：日期与 commit 短哈希分别计数，各至少 8 处（版本号不计入）
nd=$(grep -cE '20[0-9]{2}-[0-9]{2}-[0-9]{2}' "$R" || true)
[ "$nd" -ge 8 ] && echo "PASS date anchors=$nd" || { echo "FAIL date anchors=$nd (<8)"; fail=1; }
nh=$(grep -cE '\b[0-9a-f]{7,40}\b' "$R" || true)
[ "$nh" -ge 8 ] && echo "PASS commit anchors=$nh" || { echo "FAIL commit anchors=$nh (<8)"; fail=1; }
# 体量数字与盘上一致：报告必须给出「按包 LOC 表」，脚本现场算并断言每个 L2 包名后出现同一数字
node -e '
const fs=require("fs"),p=require("path");
const R=".pi/plans/layer-audit-20261219/evidence/l2-volume-report.md";const s=fs.readFileSync(R,"utf8");
const dirs=["pi-auto","pi-taskboard","pi-mailbox","pi-session-integrity","web-search","pi-agent-handoff","pi-peer-agent","pi-file-write-guard","pi-project-rules","pi-session-registry","pi-plugins-ecosystem","pi-reload-queue","pi-undo","context-meter","pi-hub-status"];
let bad=0;
for(const d of dirs){let loc=0;(function w(x){for(const f of fs.readdirSync(x,{withFileTypes:true})){if(["node_modules","test",".git","dist","archive"].includes(f.name))continue;const fp=p.join(x,f.name);if(f.isDirectory())w(fp);else if(/\.(ts|mjs|cjs|js)$/.test(f.name)&&!f.name.endsWith(".d.ts")&&!f.name.endsWith(".d.mts"))loc+=fs.readFileSync(fp,"utf8").split("\n").length;}})(d);
 const ok=new RegExp(d.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")+"[^\\n]{0,200}?"+loc+"(?![0-9])").test(s)||new RegExp(loc+"[^\\n]{0,200}?"+d.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")).test(s);
 if(!ok){console.log("FAIL LOC 对不上 "+d+" actual="+loc);bad=1}}
console.log(bad?"FAIL":"PASS 15 包 LOC 数字与盘上一致");process.exit(bad);
' || fail=1
exit "$fail"
