#!/usr/bin/env bash
# B1：pi-hub-client 包 + 4 处迁移 + 包测试。
set -u
node --input-type=module -e '
const m = await import("pi-hub-client");
const want = ["DEFAULT_HUB_PORT","hubConfigDir","normalizeHubHost","resolveHubEndpoint","authHeaders","isLocalEndpoint","hubManaged"];
const miss = want.filter((k) => !(k in m));
if (miss.length) { console.error("缺导出: " + miss.join(",")); process.exit(1); }
console.log("hub-client exports OK: " + want.length);
' || exit 1
npm test -w pi-hub-client --silent || exit 1
for p in pi-agent-handoff pi-peer-agent pi-taskboard pi-auto; do
  echo "--- $p"
  npm test -w "$p" --silent || exit 1
done
grep -q 'pi-hub-client' pi-agent-handoff/src/providers/hub.ts || { echo "handoff hub.ts 未接 pi-hub-client"; exit 1; }
grep -q 'pi-hub-client' pi-peer-agent/src/transports/hub.mjs || { echo "peer hub.mjs 未接 pi-hub-client"; exit 1; }
grep -q 'pi-hub-client' pi-taskboard/src/boot.mjs || { echo "taskboard boot.mjs 未接 pi-hub-client"; exit 1; }
node -e '
const s=require("fs").readFileSync("tools/boundary-gates.mjs","utf8");
const m=/id:\s*"hub-endpoint"[\s\S]*?legacy:\s*\[([\s\S]*?)\]/.exec(s);
if(!m) { console.error("未见 hub-endpoint legacy 段"); process.exit(1); }
const files=[...m[1].matchAll(/pi-[a-z-]+\/[^"]+/g)].map(x=>x[0]);
const bad=files.filter(f=>!/lease/.test(f));
if(bad.length) { console.error("hub-endpoint legacy 未收紧: "+bad.join(",")); process.exit(1); }
' || exit 1
echo "B1_OK"
