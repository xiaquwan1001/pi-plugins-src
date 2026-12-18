#!/usr/bin/env bash
# C1：元数据同步 + G5 新 capability + 全量轻门 + contract-check + verify。
set -u
node tools/boundary-gates.mjs g2 || exit 1
node tools/boundary-gates.mjs g4 || exit 1
node tools/boundary-gates.mjs g5 || exit 1
node -e '
const s=require("fs").readFileSync("tools/boundary-gates.mjs","utf8");
const m=/id:\s*"path-json-io"[\s\S]*?legacy:\s*\[([\s\S]*?)\]/.exec(s);
if(!m) { console.error("G5 缺 path-json-io capability"); process.exit(1); }
if(m[1].replace(/\/\/[^\n]*/g,"").replace(/[\s,]/g,"")!=="") { console.error("path-json-io legacy 应为空"); process.exit(1); }
' || exit 1
node scripts/check-catalog.mjs || exit 1
node scripts/check-registration-matrix.mjs --check || exit 1
npm run typecheck --silent || exit 1
node pi-mailbox/bin/contract-check.mjs || exit 1
bash scripts/check-release-face.sh --tests || exit 1
bash tools/verify.sh || exit 1
echo "C1_OK"
