#!/usr/bin/env bash
# b1-runtime —— mailbox 开关/contract/integrity quiet/browserfetch 判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
fail=0
grep -q 'PI_MAILBOX_INJECT' pi-mailbox/index.ts && echo "PASS mailbox inject toggle" || { echo "FAIL mailbox inject toggle missing"; fail=1; }
grep -q 'PI_MAILBOX_POLL_MS' pi-mailbox/index.ts && echo "PASS mailbox poll env" || { echo "FAIL mailbox poll env missing"; fail=1; }
grep -q 'PI_RUNTIME_QUIET\|PI_RUNTIME_INTRUSION' pi-mailbox/index.ts && echo "PASS mailbox quiet switch" || { echo "FAIL mailbox quiet switch missing"; fail=1; }
grep -q 'listPresence\|readPresence\|pi-session-registry' pi-mailbox/src/contract.mjs && ! grep -q 'readdirSync(presenceDir(root))' pi-mailbox/src/contract.mjs && echo "PASS selfCheckMailbox via registry" || { echo "FAIL selfCheckMailbox still raw presence read"; fail=1; }
grep -q 'PI_RUNTIME_QUIET\|PI_RUNTIME_INTRUSION\|BEAT_MS.*0\|off' pi-session-integrity/src/guard.mjs && echo "PASS integrity quiet/off guard" || { echo "FAIL integrity quiet guard"; fail=1; }
grep -q 'browserfetch-' web-search/bin/browserfetch.mjs && grep -q 'prune\|cleanup\|rmSync' web-search/bin/browserfetch.mjs && echo "PASS browserfetch profile cleanup" || { echo "FAIL browserfetch cleanup missing"; fail=1; }
timeout -k 10 180 npm test -w pi-mailbox >/tmp/fix-b1-mailbox.log 2>&1 && echo "PASS pi-mailbox tests" || { echo "FAIL pi-mailbox tests"; tail -10 /tmp/fix-b1-mailbox.log; fail=1; }
timeout -k 10 180 npm test -w pi-session-integrity >/tmp/fix-b1-integrity.log 2>&1 && echo "PASS pi-session-integrity tests" || { echo "FAIL pi-session-integrity tests"; tail -10 /tmp/fix-b1-integrity.log; fail=1; }
exit "$fail"
