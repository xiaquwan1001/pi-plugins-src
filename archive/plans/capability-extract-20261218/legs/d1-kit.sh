#!/usr/bin/env bash
# D1：kit 新导出 + taskboard 迁移 + 测试。
set -u
node --input-type=module -e '
const m = await import("pi-plugin-kit");
for (const k of ["parseDurationMs","writeFileAtomic"]) {
  if (!(k in m)) { console.error("kit 缺导出: " + k); process.exit(1); }
}
console.log("kit new exports OK");
' || exit 1
npm test -w pi-plugin-kit --silent || exit 1
npm test -w pi-taskboard --silent || exit 1
grep -q 'parseDurationMs' pi-taskboard/src/boot.mjs || { echo "boot.mjs 未改接 parseDurationMs"; exit 1; }
grep -q 'writeFileAtomic' pi-taskboard/src/pointer.mjs || { echo "pointer.mjs 未改接 writeFileAtomic"; exit 1; }
node -e '
const s=require("fs").readFileSync("tools/boundary-gates.mjs","utf8");
for (const id of ["duration-parse","atomic-rename"]) {
  const m=new RegExp("id:\\s*\""+id+"\"[\\s\\S]*?legacy:\\s*\\[([\\s\\S]*?)\\]").exec(s);
  if(!m) { console.error("未见 "+id+" legacy 段"); process.exit(1); }
  if(/pi-taskboard\//.test(m[1])) { console.error(id+" legacy 仍含 taskboard"); process.exit(1); }
}
' || exit 1
echo "D1_OK"
