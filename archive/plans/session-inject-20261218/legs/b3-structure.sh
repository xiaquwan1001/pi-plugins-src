#!/usr/bin/env bash
# B3：5 处调用点不再直接调 sendUserMessage；五包依赖已接；G5 message-inject legacy 已清空。
set -u
[ -L node_modules/pi-session-inject ] || { echo "workspace 软链 node_modules/pi-session-inject 不存在"; exit 1; }
for f in \
  pi-auto/extensions/pi-auto.ts \
  pi-agent-handoff/extensions/pi-agent-handoff.ts \
  pi-mailbox/index.ts \
  pi-reload-queue/extensions/pi-reload-queue.ts \
  pi-undo/extensions/undo.ts; do
  if grep -nE '\bsendUserMessage\s*\(' "$f" >/dev/null 2>&1; then
    echo "$f 仍直接调用 sendUserMessage("; exit 1
  fi
done
grep -q 'pi-session-inject' pi-auto/extensions/pi-auto.ts || { echo "pi-auto 未接 pi-session-inject"; exit 1; }
grep -q 'pi-session-inject' pi-agent-handoff/extensions/pi-agent-handoff.ts || { echo "handoff 未接 pi-session-inject"; exit 1; }
grep -q 'pi-session-inject' pi-mailbox/index.ts || { echo "mailbox 未接 pi-session-inject"; exit 1; }
grep -q 'pi-session-inject' pi-reload-queue/extensions/pi-reload-queue.ts || { echo "reload-queue 未接 pi-session-inject"; exit 1; }
grep -q 'pi-session-inject' pi-undo/extensions/undo.ts || { echo "undo 未接 pi-session-inject"; exit 1; }
for p in pi-auto pi-agent-handoff pi-mailbox pi-reload-queue pi-undo; do
  grep -q '"pi-session-inject"' "$p/package.json" || { echo "$p/package.json 缺 pi-session-inject 依赖"; exit 1; }
done
out=$(node tools/boundary-gates.mjs g5) || { echo "$out"; exit 1; }
echo "$out" | grep -q 'violations=0' || { echo "G5 未绿: $out"; exit 1; }
node -e '
const s=require("fs").readFileSync("tools/boundary-gates.mjs","utf8");
const m=/id:\s*"message-inject"[\s\S]*?legacy:\s*\[([\s\S]*?)\]/.exec(s);
if(!m) { console.error("未见 message-inject legacy 段"); process.exit(1); }
const files=[...m[1].matchAll(/pi-[a-z-]+\/[^"]+/g)].map(x=>x[0]);
if(files.length) { console.error("message-inject legacy 未清空: "+files.join(",")); process.exit(1); }
' || exit 1
echo "B3_OK"
