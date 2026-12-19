#!/usr/bin/env bash
# a1-shared —— homeDir/sha256Hex 收敛判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
fail=0
node --input-type=module -e "import('./pi-plugin-kit/index.mjs').then(m=>{if(typeof m.homeDir!=='function'){console.error('homeDir missing');process.exit(1)} if(typeof m.sha256Hex!=='function'){console.error('sha256Hex missing');process.exit(1)} console.log('PASS kit exports homeDir+sha256Hex')})" || fail=1
for f in pi-auto/src/units/session/boot-done.ts pi-hub-client/index.mjs pi-wechat-gateway/src/config.ts; do
  grep -q 'homeDir' "$f" && grep -q 'pi-plugin-kit' "$f" && echo "PASS $f uses kit homeDir" || { echo "FAIL $f not using kit homeDir"; fail=1; }
done
for f in pi-agent-handoff/src/brief.ts pi-auto/src/units/boot/index.ts pi-auto/src/units/session/boot-done.ts pi-file-write-guard/src/readstate.ts pi-mailbox/src/delivery/plan.ts pi-peer-agent/src/state.mjs pi-session-integrity/src/paths.mjs; do
  if grep -q 'createHash("sha256")\|createHash(.sha256.)' "$f"; then echo "FAIL $f still createHash sha256"; fail=1; fi
  grep -q 'sha256Hex' "$f" && echo "PASS $f uses sha256Hex" || { echo "FAIL $f missing sha256Hex"; fail=1; }
done
if grep -R 'createHash("sha256")' -n pi-agent-handoff/src pi-auto/src pi-file-write-guard/src pi-mailbox/src pi-peer-agent/src pi-session-integrity/src 2>/dev/null | head -5 | grep -q .; then
  echo "WARN remaining createHash in scope (check allowlist)"
fi
timeout -k 10 120 npm test -w pi-plugin-kit >/tmp/fix-a1-kit.log 2>&1 && echo "PASS pi-plugin-kit tests" || { echo "FAIL pi-plugin-kit tests"; tail -10 /tmp/fix-a1-kit.log; fail=1; }
exit "$fail"
