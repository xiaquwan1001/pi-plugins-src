#!/usr/bin/env bash
# c1-docs —— provider 机检/ownership/registry stale-context 判据
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
fail=0
grep -q 'logs' pi-session-registry/extensions/pi-session-registry.ts
grep -q 'logs/\*' docs/ownership.md && grep -q 'pi-session-registry' docs/ownership.md && echo "PASS ownership logs writer documented" || { echo "FAIL ownership logs writer doc"; fail=1; }
grep -q 'mcp.json 当前未挂 web-search\|当前 mcp.json' docs/ownership.md && echo "PASS ownership mcp current state" || { echo "FAIL ownership mcp current state"; fail=1; }
grep -q 'isStaleContextError' pi-session-registry/extensions/pi-session-registry.ts && echo "PASS registry uses isStaleContextError" || { echo "FAIL registry stale regex not converged"; fail=1; }
grep -q 'Symbol.for\|??=' scripts/check-registration-matrix.mjs && echo "PASS matrix provider pattern broadened" || { echo "FAIL matrix provider pattern"; fail=1; }
node scripts/check-registration-matrix.mjs --check >/tmp/fix-c1-matrix.log 2>&1 && echo "PASS registration matrix check" || { echo "FAIL registration matrix check"; tail -10 /tmp/fix-c1-matrix.log; fail=1; }
node tools/boundary-gates.mjs g5 >/tmp/fix-c1-g5.log 2>&1 && echo "PASS G5 capability gate" || { echo "FAIL G5 gate"; tail -10 /tmp/fix-c1-g5.log; fail=1; }
timeout -k 10 180 npm test -w pi-session-registry >/tmp/fix-c1-registry.log 2>&1 && echo "PASS pi-session-registry tests" || { echo "FAIL pi-session-registry tests"; tail -10 /tmp/fix-c1-registry.log; fail=1; }
exit "$fail"
