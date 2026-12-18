#!/usr/bin/env bash
# C1：pi-source-gate 包 + 2 处迁移 + 包测试。
set -u
node --input-type=module -e '
const m = await import("pi-source-gate");
const want = ["parseAllowDocument","allowWorkspace","resolveAllowFile","sourceAllowed"];
const miss = want.filter((k) => !(k in m));
if (miss.length) { console.error("缺导出: " + miss.join(",")); process.exit(1); }
console.log("source-gate exports OK: " + want.length);
' || exit 1
npm test -w pi-source-gate --silent || exit 1
npm test -w pi-peer-agent --silent || exit 1
npm test -w pi-taskboard --silent || exit 1
grep -q 'pi-source-gate' pi-peer-agent/src/policy.mjs || { echo "peer policy.mjs 未接 pi-source-gate"; exit 1; }
grep -q 'pi-source-gate' pi-taskboard/src/pump.mjs || { echo "taskboard pump.mjs 未接 pi-source-gate"; exit 1; }
node -e '
const s=require("fs").readFileSync("tools/boundary-gates.mjs","utf8");
const m=/id:\s*"source-gate"[\s\S]*?legacy:\s*\[([\s\S]*?)\]/.exec(s);
if(!m) { console.error("未见 source-gate legacy 段"); process.exit(1); }
const files=[...m[1].matchAll(/pi-[a-z-]+\/[^"]+/g)].map(x=>x[0]);
if(files.length) { console.error("source-gate legacy 未清空: "+files.join(",")); process.exit(1); }
' || exit 1
echo "C1_OK"
