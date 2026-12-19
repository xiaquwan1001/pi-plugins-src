#!/usr/bin/env bash
# c1-layer —— 分层/文档收口判据：plugin-review structure 0 findings + ownership/capabilities/README 同步
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
fail=0
# plugin-review structure 余留 findings 清零（空/坏 JSON 必须 FAIL，不是假绿）
PRJ=$(mktemp /tmp/c1-pr.XXXXXX.json); PRE=$(mktemp /tmp/c1-pr.XXXXXX.err)
timeout -k 10 180 node scripts/plugin-review.mjs --mode structure --json --no-write >"$PRJ" 2>"$PRE"
prc=$?
if [ "$prc" -ne 0 ]; then echo "FAIL plugin-review rc=$prc"; tail -5 "$PRE"; fail=1; fi
node -e '
const fs=require("fs");const f=process.argv[1];
let j; try{j=JSON.parse(fs.readFileSync(f,"utf8"));}catch(e){console.log("FAIL plugin-review JSON 读不出: "+e.message);process.exit(1);}
const list=(j.structure&&j.structure.findings)||[];
if(!Array.isArray(list)){console.log("FAIL structure.findings 非数组");process.exit(1);}
if(list.length){console.log("FAIL structure findings="+list.length);for(const x of list)console.log("  "+x.sev+" "+x.pkg+" "+x.msg);process.exit(1);}
console.log("PASS plugin-review structure findings=0");' "$PRJ" || fail=1
rm -f "$PRJ" "$PRE"
# ownership / capabilities 同步 loop 与拆分后路径
grep -qi 'loop' docs/ownership.md && echo "PASS ownership 提及 loop" || { echo "FAIL ownership 未登记 loop"; fail=1; }
grep -q 'agent_before_settle' docs/ownership.md && echo "PASS ownership 保留 agent_before_settle 行" || { echo "FAIL ownership 缺 agent_before_settle"; fail=1; }
grep -q 'policy/loop.ts' docs/capabilities.md && echo "PASS capabilities 登记 policy/loop.ts" || { echo "FAIL capabilities 缺 policy/loop.ts"; fail=1; }
grep -q 'delivery/plan.ts' docs/capabilities.md && echo "PASS capabilities 登记 delivery/plan.ts" || { echo "FAIL capabilities 缺 delivery/plan.ts"; fail=1; }
grep -q 'extensions/parts' docs/capabilities.md && echo "PASS capabilities 登记 extensions/parts" || { echo "FAIL capabilities 缺 extensions/parts"; fail=1; }
# pi-session-integrity README 版本漂移修正：必须出现当前 package.json 版本且不再写「未发布」
ver=$(node -p 'require("./pi-session-integrity/package.json").version')
grep -q "$ver" pi-session-integrity/README.md && echo "PASS session-integrity README 版本=$ver" || { echo "FAIL README 未对齐版本 $ver"; fail=1; }
if grep -q '未发布' pi-session-integrity/README.md; then echo "FAIL README 仍写未发布"; fail=1; else echo "PASS README 无未发布残留"; fi
# 4 个 L1 README 主题覆盖由 plugin-review findings=0 兜底；再核对文件非空
for f in pi-session-inject/README.md pi-hub-client/README.md pi-source-gate/README.md pi-project-rules/README.md; do
  [ -s "$f" ] || { echo "FAIL missing $f"; fail=1; }
done
echo "PASS README 主题检查（由 plugin-review 兜底）"
exit "$fail"
