#!/usr/bin/env bash
# lane a 腿 2：形态收敛与文档漂移的判据复核（阳性断言 + ownership 表可解析护栏）
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
fail=0
# 1) ownership §1 登记 pi-project-rules 三个事件
for ev in session_start session_compact session_tree; do
  if awk -v ev="$ev" '$0 ~ "\\| `"ev"` \\|" && $0 ~ /pi-project-rules/' docs/ownership.md | grep -q .; then
    echo "PASS ownership $ev 含 pi-project-rules"
  else
    echo "FAIL ownership §1 漏 pi-project-rules@$ev"; fail=1
  fi
done
# 2) plugin-review 结构模式：共管未登记类 P2 应为 0
REVIEW_JSON="$(timeout -k 10 300 node scripts/plugin-review.mjs --mode structure --json --no-write 2>/dev/null)"
echo "$REVIEW_JSON" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const j=JSON.parse(s); const f=(j.structure&&j.structure.findings)||[];
  const overlap=f.filter(x=>/共管未登记/.test(x.msg||""));
  console.log((overlap.length===0?"PASS":"FAIL")+" plugin-review 共管未登记 P2="+overlap.length);
  process.exit(overlap.length===0?0:1);
});' || fail=1
# 3) web-search 源码入 src/，根不再有 .ts 源码；pi.extensions 指 ./src/index.ts
if ls web-search/*.ts >/dev/null 2>&1; then echo "FAIL web-search 根仍残留 .ts: $(ls web-search/*.ts)"; fail=1; else echo "PASS web-search 根无 .ts"; fi
node -e '
const p=require("./web-search/package.json");
const ok=p.pi.extensions[0]==="./src/index.ts" && p.exports["."]==="./src/index.ts" && (p.files||[]).includes("src");
console.log((ok?"PASS":"FAIL")+" web-search pi.extensions/exports/files 指 src/");
process.exit(ok?0:1)' || fail=1
# 4) 3 包 files 含 docs 且 README 引用的 docs/demo.png 在包内
for d in pi-agent-handoff pi-file-write-guard pi-mailbox; do
  node -e '
  const p=require("./'$d'/package.json");
  const ok=(p.files||[]).includes("docs");
  console.log((ok?"PASS":"FAIL")+" '$d' files 含 docs"); process.exit(ok?0:1)' || fail=1
done
# 5) pi-project-rules 包根 exports 指扩展入口；engine 子路径仍可用
node -e '
const p=require("./pi-project-rules/package.json");
const ok=p.exports["."]==="./extensions/project-rules.ts";
console.log((ok?"PASS":"FAIL")+" pi-project-rules exports[.] -> 扩展入口");process.exit(ok?0:1)' || fail=1
node -e 'import("pi-project-rules/engine").then(m=>{
  const ok=typeof (m.pathGlob||m.sha256||m.canonicalJson||Object.values(m)[0])!=="undefined";
  console.log((ok?"PASS":"FAIL")+" pi-project-rules/engine 可 import");process.exit(ok?0:1)
}).catch(e=>{console.log("FAIL pi-project-rules/engine import: "+e.message);process.exit(1)})' || fail=1
# 6) 非空护栏（不是阴性控制）：只断言 ownership 表可解析、判据不是空跑；
#    阴性对照（抹掉登记行后应报「共管未登记」）此处不再冒充，避免空断言。
if grep -q "session_start" docs/ownership.md; then echo "PASS ownership 表可解析（非空护栏，非阴性控制）"; else echo "FAIL ownership 表不可解析"; fail=1; fi
exit "$fail"
