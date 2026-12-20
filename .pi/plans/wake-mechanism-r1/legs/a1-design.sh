#!/usr/bin/env bash
# A —— plugin 侧唤醒审计 + 设计草案。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"; ROOT="${ROOT:-$(pwd)}"; cd "$ROOT" || exit 1
export D=".pi/plans/wake-mechanism-r1"
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "audit-file" '[ -s "$D/evidence/plugin-wake-audit.md" ] 2>/dev/null || [ -s "$D/evidence/plugin-wake-audit.md" ]'
ck "design-file" '[ -s "$D/PLUGIN-WAKE-DESIGN.md" ] && [ "$(wc -c < "$D/PLUGIN-WAKE-DESIGN.md")" -ge 2000 ]'
ck "entries-covered" 'for k in mailbox peer-agent auto-boot wake-offline handoff lease; do grep -qi "$k" "$D/evidence/plugin-wake-audit.md" "$D/evidence/plugin-wake-audit.md" 2>/dev/null || exit 1; done'
ck "protocol-keywords" 'grep -qiE "POST /v1/sessions|resume|resume" "$D/PLUGIN-WAKE-DESIGN.md" && grep -qiE "冷却|cooldown|幂等" "$D/PLUGIN-WAKE-DESIGN.md" && grep -qiE "待拍|open question|待定" "$D/PLUGIN-WAKE-DESIGN.md"'
ck "anchors" 'grep -qE "[A-Za-z0-9._-]+\.(mjs|ts|md):[0-9]+" "$D/evidence/plugin-wake-audit.md"'
exit $fail
