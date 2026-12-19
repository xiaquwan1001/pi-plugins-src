#!/usr/bin/env bash
# d1-comments —— 臃肿/流水账注释清理判据（P0/P1）：目标块缩小 + 门/用例仍绿
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
fail=0
# 合同 gate 头注释（原 14-45 约 29 行流水账）— 文件已在 tests/contracts
f=tests/contracts/contract-check.mjs
if [ -f "$f" ]; then
  h=$(head -45 "$f" | grep -cE '^\s*(//|\*|/\*)' || true)
  [ "$h" -le 24 ] && echo "PASS contract-check 头部注释 $h 行(<=24)" || { echo "FAIL contract-check 头部注释仍 $h 行"; fail=1; }
fi
# web-search config 头注释（原 1-54 其中 34-51 示例）
f=web-search/src/config.ts
h=$(head -60 "$f" | grep -cE '^\s*(\*|//|/\*)' || true)
[ "$h" -le 36 ] && echo "PASS web-search/src/config.ts 头注释 $h 行(<=36)" || { echo "FAIL web-search config 头注释 $h 行"; fail=1; }
# handoff 扩展头注释（原 1-44）
f=pi-agent-handoff/extensions/pi-agent-handoff.ts
h=$(head -45 "$f" | grep -cE '^\s*(\*|//|/\*)' || true)
[ "$h" -le 24 ] && echo "PASS handoff 扩展头注释 $h 行(<=24)" || { echo "FAIL handoff 扩展头注释 $h 行"; fail=1; }
# session-registry 头注释（原 4-19 流水账）
f=pi-session-registry/src/registry.mjs
h=$(head -25 "$f" | grep -cE '^\s*(\*|//|/\*)' || true)
[ "$h" -le 12 ] && echo "PASS registry.mjs 头注释 $h 行(<=12)" || { echo "FAIL registry.mjs 头注释 $h 行"; fail=1; }
# integrity core 头注释（原 1-28）
f=pi-session-integrity/core.mjs
h=$(head -30 "$f" | grep -cE '^\s*(\*|//|/\*)' || true)
[ "$h" -le 16 ] && echo "PASS integrity core 头注释 $h 行(<=16)" || { echo "FAIL core.mjs 头注释 $h 行"; fail=1; }
# file-write-guard readkind 头注释（原 1-25）
f=pi-file-write-guard/src/readkind.ts
h=$(head -28 "$f" | grep -cE '^\s*(\*|//|/\*)' || true)
[ "$h" -le 14 ] && echo "PASS readkind.ts 头注释 $h 行(<=14)" || { echo "FAIL readkind.ts 头注释 $h 行"; fail=1; }
# 流水账标记（lane 日期/旧版本过程行）不得在 hub.mjs 里
if [ -f pi-peer-agent/src/transports/hub.mjs ]; then
  grep -nE "lane [A-Z]|2026-[0-9]{2}-[0-9]{2}.*(下沉|迁移|本轮)" pi-peer-agent/src/transports/hub.mjs | head -3
  c=$(grep -cE "2026-[0-9]{2}-[0-9]{2}.*(下沉|迁移|本轮)" pi-peer-agent/src/transports/hub.mjs || true)
  [ "$c" -eq 0 ] && echo "PASS hub.mjs 无日期流水账" || { echo "FAIL hub.mjs 仍有 $c 处日期流水账"; fail=1; }
fi
outv=$(timeout -k 10 300 bash tools/verify.sh 2>&1 | tail -3); echo "$outv"
echo "$outv" | grep -q "fail=0" && echo "PASS verify.sh fail=0" || { echo "FAIL verify.sh"; fail=1; }
# 相关包用例
for p in pi-taskboard pi-auto pi-mailbox pi-agent-handoff pi-session-integrity pi-session-registry pi-peer-agent pi-file-write-guard web-search; do
  if [ -d "$p" ]; then
    timeout -k 10 300 npm test -w "$p" >/tmp/d1-test-$p.log 2>&1; rc=$?
    [ "$rc" -eq 0 ] && echo "PASS npm test -w $p" || { echo "FAIL npm test -w $p (log /tmp/d1-test-$p.log)"; fail=1; }
  fi
done
exit "$fail"
