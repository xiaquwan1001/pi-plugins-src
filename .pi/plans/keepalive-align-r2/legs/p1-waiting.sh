#!/usr/bin/env bash
# P-1 —— pi-auto-core waiting 双轨 / null-deadline 30min / pruneWaiting / 词表 mailbox|taskboard。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/keepalive-align-r2"
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }

ck "version-040" 'node -e "const p=require(\"./pi-auto-core/package.json\"); if(p.version!==\"0.4.0\"){console.error(p.version);process.exit(1)}"'
ck "exports-frozen" 'node --input-type=module -e "
import * as w from \"./pi-auto-core/src/waiting.mjs\";
for (const n of [\"writeWaitingForSession\",\"removeWaitingForSession\",\"readWaitingEntriesForSession\",\"validExpectWake\",\"pruneWaiting\",\"WAITING_SOURCES\",\"WAITING_GRACE_MS\"]) {
  if (!(n in w)) { console.error(\"missing \"+n); process.exit(1); }
}
if (JSON.stringify(w.WAITING_SOURCES)!==JSON.stringify([\"mailbox\",\"taskboard\"])) { console.error(\"sources=\"+JSON.stringify(w.WAITING_SOURCES)); process.exit(1); }
if (w.WAITING_GRACE_MS !== 30*60*1000) { console.error(\"grace=\"+w.WAITING_GRACE_MS); process.exit(1); }
"'
ck "offline-write-bysession" 'T=$(mktemp -d); PI_AUTO_AGENT_STATE="$T" node --input-type=module -e "
import fs from \"node:fs\";
import path from \"node:path\";
import * as w from \"./pi-auto-core/src/waiting.mjs\";
const root = process.env.PI_AUTO_AGENT_STATE;
const dl = new Date(Date.now()+3600000).toISOString();
const ok = w.writeWaitingForSession(\"sess-offline-1\", { source: \"mailbox\", ref: \"msg-1\", deadline: dl });
if (!ok) { console.error(\"write returned false\"); process.exit(1); }
const f = path.join(root, \"waiting\", \"by-session\", \"sess-offline-1.json\");
if (!fs.existsSync(f)) { console.error(\"missing \"+f); process.exit(1); }
const disk = JSON.parse(fs.readFileSync(f, \"utf8\"));
if (disk.contractVersion !== 3 || disk.sessionId !== \"sess-offline-1\" || !Array.isArray(disk.entries) || disk.entries.length !== 1) { console.error(JSON.stringify(disk)); process.exit(1); }
if (disk.entries[0].source !== \"mailbox\" || disk.entries[0].ref !== \"msg-1\") { console.error(JSON.stringify(disk.entries)); process.exit(1); }
const rmOk = w.removeWaitingForSession(\"sess-offline-1\", { source: \"mailbox\", ref: \"msg-1\" });
if (!rmOk) { console.error(\"remove returned false\"); process.exit(1); }
const after = JSON.parse(fs.readFileSync(f, \"utf8\"));
if (after.entries.length !== 0) { console.error(\"not removed: \"+JSON.stringify(after.entries)); process.exit(1); }
"; rc=$?; rm -rf "$T"; exit $rc'
ck "null-deadline-30min" 'node --input-type=module -e "
import * as w from \"./pi-auto-core/src/waiting.mjs\";
const now = Date.now();
const mk = (ageMin) => ({ source: \"mailbox\", ref: \"r\", since: new Date(now - ageMin*60000).toISOString(), deadline: null });
if (w.validExpectWake([mk(31)], now).length !== 0) { console.error(\"31min null-deadline not expired\"); process.exit(1); }
if (w.validExpectWake([mk(10)], now).length !== 1) { console.error(\"10min null-deadline dropped\"); process.exit(1); }
if (w.validExpectWake([{ source: \"mailbox\", ref: \"r\", since: new Date(now-1000).toISOString(), deadline: new Date(now+60000).toISOString() }], now).length !== 1) { console.error(\"future deadline dropped\"); process.exit(1); }
"'
ck "subagent-rejected" 'T=$(mktemp -d); PI_AUTO_AGENT_STATE="$T" node --input-type=module -e "
import * as w from \"./pi-auto-core/src/waiting.mjs\";
const ok = w.writeWaitingForSession(\"s1\", { source: \"subagent\", ref: \"x\" });
if (ok) { console.error(\"subagent source accepted\"); process.exit(1); }
"; rc=$?; rm -rf "$T"; exit $rc'
ck "lane-report" '[ -s "$D/LANE-p1.md" ] && grep -q "gate 退出码：0" "$D/LANE-p1.md" && grep -q "阴控" "$D/LANE-p1.md"'

out=$(timeout -k 20 300 node --test pi-auto-core/test/*.test.mjs 2>&1); rc=$?
if [ $rc -eq 0 ]; then echo "PASS core-test $(echo "$out" | grep -E '^# (tests|pass|fail)' | tr '\n' ' ')"; else echo "FAIL core-test"; echo "$out" | tail -20; fail=1; fi
ck "contract-check" 'node tests/contracts/contract-check.mjs | tail -1 | grep -qE "fail=0"'
ck "g5" 'node tools/boundary-gates.mjs g5 | tail -1 | grep -q "violations=0"'
exit $fail
