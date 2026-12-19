#!/usr/bin/env bash
# A1（lane a）—— 4 项能力已在 kit 单一定义 + 消费方改薄 + G5 登记 + 6 包测试。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }

# 1. kit 导出面
ck "kit-exports" 'node --input-type=module -e "
import * as k from \"./pi-plugin-kit/index.mjs\";
for (const n of [\"globToRegExp\",\"sha256Hex\",\"canonicalJson\",\"sessionIdOf\",\"countSpawnsThisHour\"]) if (typeof k[n] !== \"function\") { console.error(\"missing \"+n); process.exit(1); }
"'

# 2. 消费方不得再有本地第二份实现
ck "glob-single" '! grep -qE "^[[:space:]]*(export )?function globToRegExp" pi-file-write-guard/src/glob.ts pi-project-rules/src/engine.mjs && grep -q "globToRegExp" pi-file-write-guard/src/glob.ts && grep -q "globToRegExp" pi-project-rules/src/engine.mjs'
ck "hash-single" '! grep -q "createHash(\"sha256\")" pi-taskboard/src/core.mjs pi-project-rules/src/engine.mjs pi-auto/src/kit/paths.ts && ! grep -qE "^(export )?function canonicalJson" pi-project-rules/src/engine.mjs'
ck "sessionid-single" '! grep -qE "function sessionIdOf" pi-auto/src/units/bg/index.ts pi-auto/src/units/timer/index.ts pi-project-rules/src/gate.mjs'
ck "spawncount-single" '! grep -qE "function countSpawnsThisHour" pi-peer-agent/src/state.mjs pi-taskboard/src/pump.mjs'

# 3. G5 与能力登记
node tools/boundary-gates.mjs g5 | tail -1
ck "g5-green" 'node tools/boundary-gates.mjs g5'
ck "g5-caps" 'node -e "
const s=require(\"fs\").readFileSync(\"tools/boundary-gates.mjs\",\"utf8\");
const block=s.slice(s.indexOf(\"const CAPABILITIES\"), s.indexOf(\"function g5\"));
for (const id of [\"glob-match\",\"hash-canonical-json\",\"session-id\",\"spawn-count\"]) {
  const re=new RegExp(\"id:\\\\s*\\\"\"+id+\"\\\"[\\\\s\\\\S]*?legacy:\\\\s*\\\\[([\\\\s\\\\S]*?)\\\\]\");
  const m=re.exec(block); if(!m){console.error(\"missing cap \"+id);process.exit(1);}
  if(m[1].replace(/\\/\\/[^\\n]*/g,\"\").replace(/[\\s,]/g,\"\")){console.error(\"legacy not empty \"+id);process.exit(1);}
}"'
ck "docs-caps" 'for id in glob-match hash-canonical-json session-id spawn-count; do grep -q "$id" docs/capabilities.md || exit 1; done'

# 4. 6 包测试（真实用例）
for p in pi-plugin-kit pi-file-write-guard pi-project-rules pi-taskboard pi-auto pi-peer-agent; do
  out=$(timeout -k 20 600 npm test -w "$p" --silent 2>&1); rc=$?
  if [ $rc -eq 0 ]; then echo "PASS test:$p $(echo "$out" | grep -E '^ℹ (tests|pass)' | tr '\n' ' ')"; else echo "FAIL test:$p"; echo "$out" | tail -15; fail=1; fi
done
exit $fail
