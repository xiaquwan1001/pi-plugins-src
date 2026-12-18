#!/usr/bin/env bash
# B4：kit 导出 6 个新函数；pi-auto 的 duration/schedule 不再有本地实现体；4 处 audit 包装改走 kit。
set -u
node -e '
import("pi-plugin-kit").then(m=>{
  const want=["parseAfter","every","cancel","unref","guard","appendAuditLine"];
  const miss=want.filter(k=>typeof m[k]!=="function");
  if(miss.length){console.error("kit 缺导出: "+miss.join(","));process.exit(1);}
  console.log("kit exports OK: "+want.join(","));
});' || exit 1
if grep -qE 'export function parseAfter' pi-auto/src/kit/duration.ts 2>/dev/null; then echo "pi-auto duration.ts 仍有本地 parseAfter 实现"; exit 1; fi
if grep -qE 'export function (every|cancel)\b' pi-auto/src/kit/schedule.ts 2>/dev/null; then echo "pi-auto schedule.ts 仍有本地 every/cancel 实现"; exit 1; fi
for f in pi-auto/src/kit/paths.ts pi-agent-handoff/src/audit-log.ts pi-peer-agent/src/state.mjs pi-reload-queue/extensions/pi-reload-queue.ts; do
  grep -q 'appendAuditLine' "$f" || { echo "$f 未改走 appendAuditLine"; exit 1; }
done
echo "B4_OK"
