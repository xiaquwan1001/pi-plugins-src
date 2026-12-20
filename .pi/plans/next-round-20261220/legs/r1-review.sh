#!/usr/bin/env bash
# R1 —— 独立复核报告：verdict + 全门重跑读数 + 三份商议稿抽核。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/next-round-20261220"  # export: ck 用 bash -c 子壳
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "report" '[ -s "$D/evidence/reviewer-report.md" ] && [ "$(wc -c < "$D/evidence/reviewer-report.md")" -ge 600 ]'
ck "verdict" 'grep -qE "verdict[[:space:]]*[=:].*(PASS|FAIL)" -i "$D/evidence/reviewer-report.md"'
ck "gate-readings" 'grep -qE "SUMMARY pass=|G5 capabilities=|pass=34 fail=0" "$D/evidence/reviewer-report.md"'
ck "consults-reviewed" 'for f in CONSULT-keepalive.md CONSULT-boot-lobcorp.md CONSULT-mailbox-wake.md; do grep -q "$f" "$D/evidence/reviewer-report.md" || exit 1; done'
exit $fail
