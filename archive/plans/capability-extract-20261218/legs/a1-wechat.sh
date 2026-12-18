#!/usr/bin/env bash
# A1：wechat 测试全绿 + audit-log legacy 收紧 + 无 JSONL appendFileSync 残留。
set -u
npm test -w pi-wechat-gateway --silent || exit 1
grep -nE 'appendFileSync\s*\([^;]{0,260}?JSON\.stringify\s*\(\s*\{\s*ts\s*:' pi-wechat-gateway/src/gateway.ts >/dev/null 2>&1 && {
  echo "gateway.ts 仍有 JSONL appendFileSync 实现体"; exit 1; }
grep -q 'appendAuditLine' pi-wechat-gateway/src/gateway.ts || { echo "gateway.ts 未改调 kit appendAuditLine"; exit 1; }
node -e '
const s=require("fs").readFileSync("tools/boundary-gates.mjs","utf8");
const m=/id:\s*"audit-log"[\s\S]*?legacy:\s*\[([\s\S]*?)\]/.exec(s);
if(!m) { console.error("未见 audit-log legacy 段"); process.exit(1); }
if(/pi-wechat-gateway\/src\/gateway\.ts/.test(m[1])) { console.error("audit-log legacy 仍含 wechat"); process.exit(1); }
const p=/id:\s*"pid-alive"[\s\S]*?legacy:\s*\[([\s\S]*?)\]/.exec(s);
if(!p) { console.error("未见 pid-alive legacy 段"); process.exit(1); }
if(/pi-mailbox\/src\/presence\.mjs/.test(p[1])) { console.error("pid-alive legacy 仍含 mailbox presence.mjs"); process.exit(1); }
' || exit 1
echo "A1_OK"
