#!/usr/bin/env bash
# M1 —— mailbox 通知是否允许唤醒沉睡会话：审计证据 + 能力边界草案。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/next-round-20261220"  # export: ck 用 bash -c 子壳，未导出的 D 在子壳里为空
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "audit-file" '[ -s "$D/evidence/mailbox-wake-audit.md" ] && [ "$(wc -c < "$D/evidence/mailbox-wake-audit.md")" -ge 800 ]'
ck "consult-file" '[ -s "$D/CONSULT-mailbox-wake.md" ] && [ "$(wc -c < "$D/CONSULT-mailbox-wake.md")" -ge 800 ]'
ck "boundary" 'grep -qiE "边界|boundary|允许|不允许" "$D/CONSULT-mailbox-wake.md" && grep -qiE "沉睡|sleeping|离线|offline|唤醒|wake" "$D/CONSULT-mailbox-wake.md"'
ck "sides" 'grep -qiE "plugin|插件" "$D/CONSULT-mailbox-wake.md" && grep -qiE "hub" "$D/CONSULT-mailbox-wake.md"'
ck "anchors" 'grep -qE "file:|:[0-9]+|npm |node " "$D/evidence/mailbox-wake-audit.md"'
ck "questions" 'grep -qE "待拍|问题|Q[0-9]|分歧" "$D/CONSULT-mailbox-wake.md"'
exit $fail
