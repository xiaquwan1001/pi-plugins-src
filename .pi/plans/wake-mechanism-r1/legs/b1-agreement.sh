#!/usr/bin/env bash
# B —— hub 侧唤醒缺口 + 协定草案。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"; ROOT="${ROOT:-$(pwd)}"; cd "$ROOT" || exit 1
export D=".pi/plans/wake-mechanism-r1"
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "audit-file" '[ -s "$D/evidence/hub-wake-audit.md" ]'
ck "agreement-file" '[ -s "$D/HUB-WAKE-AGREEMENT.md" ] && [ "$(wc -c < "$D/HUB-WAKE-AGREEMENT.md")" -ge 2000 ]'
ck "hub-keywords" 'grep -qiE "resume|/v1/sessions" "$D/HUB-WAKE-AGREEMENT.md" && grep -qiE "token|令牌" "$D/HUB-WAKE-AGREEMENT.md" && grep -qiE "待拍|待定|open question" "$D/HUB-WAKE-AGREEMENT.md"'
ck "roles" 'grep -qiE "plugin" "$D/HUB-WAKE-AGREEMENT.md" && grep -qiE "hub" "$D/HUB-WAKE-AGREEMENT.md"'
ck "anchors" 'grep -qE "[A-Za-z0-9._-]+\.(mjs|ts|md):[0-9]+" "$D/evidence/hub-wake-audit.md" 2>/dev/null || grep -qE "[A-Za-z0-9._-]+\.(mjs|ts|md):[0-9]+" "$D/evidence/hub-wake-audit.md"'
exit $fail
