#!/usr/bin/env bash
# H1（占位，触发门满足后再细化）：hub HTTP 只有一处实现 + 三包测试 + G5 hub-http legacy=0 + contract-check 对拍。
set -u
node tools/boundary-gates.mjs g5 || exit 1
node -e '
const s=require("fs").readFileSync("tools/boundary-gates.mjs","utf8");
const m=/id:\s*"hub-http"[\s\S]*?legacy:\s*\[([\s\S]*?)\]/.exec(s);
if(!m) { console.error("G5 缺 hub-http capability"); process.exit(1); }
if(m[1].replace(/\/\/[^\n]*/g,"").replace(/[\s,]/g,"")!=="") { console.error("hub-http legacy 应为空"); process.exit(1); }
' || exit 1
node pi-mailbox/bin/contract-check.mjs || exit 1
npm test -w pi-agent-handoff --silent || exit 1
npm test -w pi-peer-agent --silent || exit 1
npm test -w pi-taskboard --silent || exit 1
echo "H1_OK"
