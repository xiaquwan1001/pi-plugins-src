#!/usr/bin/env bash
# A1（lane a）—— R1..R4 已在目标 owner 单一定义 + 消费方改薄 + G5 登记 + 6 包测试。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }

ck "kit-exports" 'node --input-type=module -e "
import * as k from \"./pi-plugin-kit/index.mjs\";
for (const n of [\"tokenizeCommandArgs\",\"clampText\",\"parseEnvPositiveMs\"]) if (typeof k[n] !== \"function\") { console.error(\"missing \"+n); process.exit(1); }
"'
ck "registry-export" 'node --input-type=module -e "
import * as r from \"./pi-session-registry/src/registry.mjs\";
for (const n of [\"pickReusablePeer\",\"isSubagentRunSessionFile\"]) if (typeof r[n] !== \"function\") { console.error(\"missing \"+n); process.exit(1); }
"'

ck "reuse-single" '! grep -qE "function isSubagentRunSessionFile" pi-taskboard/src/mailbox.mjs && grep -q "pickReusablePeer" pi-taskboard/src/mailbox.mjs && ! grep -qE "function pickReusablePeer" pi-peer-agent/src/state.mjs'
ck "tokenize-single" '! grep -q "const re = /\"(\[\^\"\]\*)\"" pi-taskboard/extensions/pi-taskboard.ts pi-peer-agent/extensions/pi-peer-agent.ts && grep -q "tokenizeCommandArgs" pi-taskboard/extensions/pi-taskboard.ts pi-peer-agent/extensions/pi-peer-agent.ts'
ck "clamp-single" '! grep -qE "function clampGoal" pi-agent-handoff/src/audit-log.ts pi-peer-agent/src/env.mjs'
ck "envms-single" '! grep -qE "function waitTimeoutMs" pi-agent-handoff/src/wait.ts pi-session-integrity/src/commands.mjs'

node tools/boundary-gates.mjs g5 | tail -1
ck "g5-green" 'node tools/boundary-gates.mjs g5'
ck "g5-caps" 'node -e "
const s=require(\"fs\").readFileSync(\"tools/boundary-gates.mjs\",\"utf8\");
const block=s.slice(s.indexOf(\"const CAPABILITIES\"), s.indexOf(\"function g5\"));
for (const id of [\"reusable-peer\",\"cli-tokenize\",\"clamp-goal\",\"env-positive-ms\"]) {
  const re=new RegExp(\"id:\\\\s*\\\"\"+id+\"\\\"[\\\\s\\\\S]*?legacy:\\\\s*\\\\[([\\\\s\\\\S]*?)\\\\]\");
  const m=re.exec(block); if(!m){console.error(\"missing cap \"+id);process.exit(1);}
  if(m[1].replace(/\\/\\/[^\\n]*/g,\"\").replace(/[\\s,]/g,\"\")){console.error(\"legacy not empty \"+id);process.exit(1);}
}"'
ck "docs-caps" 'for id in reusable-peer cli-tokenize clamp-goal env-positive-ms; do grep -q "$id" docs/capabilities.md || exit 1; done'

for p in pi-plugin-kit pi-session-registry pi-taskboard pi-peer-agent pi-agent-handoff pi-session-integrity; do
  out=$(timeout -k 20 600 npm test -w "$p" --silent 2>&1); rc=$?
  if [ $rc -eq 0 ]; then echo "PASS test:$p $(echo "$out" | grep -E '^ℹ (tests|pass)' | tr '\n' ' ')"; else echo "FAIL test:$p"; echo "$out" | tail -15; fail=1; fi
done
exit $fail
