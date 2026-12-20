#!/usr/bin/env bash
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
fail=0
ck(){ if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "n1-report" 'test -s .pi/plans/risk-prune-20261221/LANE-n1.md'
ck "no-evidence-dir" 'test ! -e .pi/evidence'
ck "no-boot-pointers" 'test ! -e .pi/boot/pointers'
ck "no-memory-records" 'test ! -e .pi/memory/MEMORY.md'
ck "no-sessions-snapshot" 'test ! -e sessions.md'
ck "readme-kept" '[ "$(git ls-files "README.md" "*/README.md" | wc -l)" -ge 34 ]'
ck "verify-fast" 'timeout -k 10 600 bash tools/verify.sh >/tmp/n1-verify.log 2>&1 || { tail -30 /tmp/n1-verify.log; false; }'
ck "proj-audit" 'timeout -k 10 180 proj-audit --check >/tmp/n1-audit.log 2>&1 || { tail -30 /tmp/n1-audit.log; false; }'
exit $fail
