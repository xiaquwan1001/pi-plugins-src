#!/usr/bin/env bash
# b1-runtime —— 运行时消息注入/开关审计报告判据（覆盖/锚点/数字 + 默认值实测对拍）
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
R=".pi/plans/minimal-intrusion-audit-20261219/evidence/b-runtime-injection-audit.md"
fail=0
[ -s "$R" ] && echo "PASS report exists ($(wc -c <"$R") bytes)" || { echo "FAIL report missing"; exit 1; }
n=$(wc -l <"$R"); [ "$n" -ge 90 ] && echo "PASS lines=$n" || { echo "FAIL lines=$n (<90)"; fail=1; }
for p in pi-auto pi-auto-timer pi-auto-bg pi-mailbox pi-peer-agent pi-agent-handoff pi-reload-queue pi-undo pi-file-write-guard pi-project-rules pi-session-integrity pi-taskboard pi-wechat-gateway; do
  grep -q -- "$p" "$R" && echo "PASS covers $p" || { echo "FAIL missing $p"; fail=1; }
done
for k in 开关 默认; do grep -q -- "$k" "$R" && echo "PASS has $k" || { echo "FAIL missing $k"; fail=1; }; done
a=$(grep -oE '[A-Za-z0-9_./-]+\.(mjs|ts|cjs|js):[0-9]+' "$R" | wc -l)
[ "$a" -ge 15 ] && echo "PASS file:line anchors=$a" || { echo "FAIL file:line anchors=$a (<15)"; fail=1; }
q=$(grep -oE '[0-9]{2,}(\.[0-9]+)?\s*(次|条|%|字符)?' "$R" | wc -l)
[ "$q" -ge 25 ] && echo "PASS numeric tokens=$q" || { echo "FAIL numeric tokens=$q (<25)"; fail=1; }
# 默认值实测对拍：keepAlive 默认 true / loop 默认 true 必须在报告里出现，且与代码现值一致
KA=$(node --input-type=module -e "import('./pi-auto-core/src/state.mjs').then(m=>console.log(m.initialKeepAlive({})))" 2>/dev/null)
LP=$(node --experimental-strip-types -e "import('./pi-auto/src/policy/loop.ts').then(m=>console.log(m.loopEnabled({})))" 2>/dev/null | tail -1)
[ "$KA" = "true" ] && echo "PASS measured keepAlive default=true" || { echo "FAIL keepAlive default=$KA"; fail=1; }
[ "$LP" = "true" ] && echo "PASS measured loop default=true" || { echo "FAIL loop default=$LP"; fail=1; }
grep -q 'initialKeepAlive.*true\|默认 true\|默认开' "$R" && echo "PASS report notes default-on" || { echo "FAIL report missing default-on"; fail=1; }
# 缺开关的 mailbox 必须被点名
grep -q 'PI_MAILBOX_INJECT' "$R" && echo "PASS mailbox toggle proposal" || { echo "FAIL missing mailbox toggle"; fail=1; }
exit "$fail"
