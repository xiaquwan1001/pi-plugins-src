#!/usr/bin/env bash
# A1：新包测试全绿 + 导出面齐全 + 异常态样本存在。
set -u
node --input-type=module -e '
const m = await import("pi-session-registry/lib");
const want = ["REGISTRY_API_VERSION","PRESENCE_REQUIRED","PRESENCE_CONTRACT_VERSION","DEFAULT_HEARTBEAT_MS","DEFAULT_STALE_MS","DEAD_PRESENCE_AGE_MS","PRESENCE_GC_INTERVAL_MS","registryRoot","presenceDir","pidAlive","readProcStart","readPresence","listPresence","listLivePresence","canonPath","peersInCwd","isSubagentRunSessionFile","isDescendantProcess","peerSessionPresence","writePresenceFile","resolveLabels","collectPresenceGarbage"];
const miss = want.filter((k) => !(k in m));
if (miss.length) { console.error("缺导出: " + miss.join(",")); process.exit(1); }
console.log("registry lib exports OK: " + want.length);
' || exit 1
npm test -w pi-session-registry --silent || exit 1
tdir=pi-session-registry/test
grep -rqi 'procStart' "$tdir" || { echo "测试缺 procStart 样本"; exit 1; }
grep -rqi 'token' "$tdir" || { echo "测试缺 token 样本"; exit 1; }
grep -rqiE 'stale|heartbeat' "$tdir" || { echo "测试缺心跳/过期样本"; exit 1; }
grep -rqiE 'bad|truncat|malformed|半截|坏' "$tdir" || { echo "测试缺坏 JSON 样本"; exit 1; }
files=$(find "$tdir" -name '*.test.mjs' | wc -l)
[ "$files" -ge 2 ] || { echo "测试文件太少 ($files)"; exit 1; }
echo "A1_OK"
