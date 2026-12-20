#!/usr/bin/env bash
# U1 —— 工具统一与能力下沉：G5/契约/类型/报告与既有边界（不 bump 版本、不碰拆分中的两包与 pi-hub）。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }

ck "report-exists" '[ -s .pi/plans/next-round-20261220/evidence/unify-report.md ] && [ "$(wc -c < .pi/plans/next-round-20261220/evidence/unify-report.md)" -ge 500 ]'
ck "report-anchors" 'grep -qE "(file:|:)[0-9]+|node tools/|npm " .pi/plans/next-round-20261220/evidence/unify-report.md'
ck "g5" 'node tools/boundary-gates.mjs g5 | tail -1 | grep -q "violations=0"'
ck "contract" 'node tests/contracts/contract-check.mjs | tail -1 | grep -q "pass=34 fail=0"'
ck "no-version-bump" '! git diff -U0 -- "*/package.json" | grep -qE "^[-+][[:space:]]*\"version\""'
ck "no-export-star" '! grep -rnE "^\s*export\s+\*\s+from" pi-plugin-kit/src pi-session-registry/src pi-session-inject pi-source-gate pi-hub-client pi-auto-core 2>/dev/null | grep -q .'
out=$(timeout -k 20 600 npm test -w pi-plugin-kit --silent 2>&1); rc=$?
if [ $rc -eq 0 ]; then echo "PASS kit-test"; else echo "FAIL kit-test"; echo "$out" | tail -15; fail=1; fi
out=$(timeout -k 20 600 npm run typecheck 2>&1); rc=$?
if [ $rc -eq 0 ]; then echo "PASS typecheck"; else echo "FAIL typecheck"; echo "$out" | tail -15; fail=1; fi
exit $fail
