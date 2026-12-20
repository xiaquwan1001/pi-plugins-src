#!/usr/bin/env bash
# K1 —— 会话保活核对商议稿：审计证据 + plugin/hub 两侧商议稿（非空、带实证锚点、带待拍问题）。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/next-round-20261220"  # export: ck 用 bash -c 子壳，未导出的 D 在子壳里为空
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "audit-file" '[ -s "$D/evidence/keepalive-audit.md" ] && [ "$(wc -c < "$D/evidence/keepalive-audit.md")" -ge 800 ]'
ck "consult-file" '[ -s "$D/CONSULT-keepalive.md" ] && [ "$(wc -c < "$D/CONSULT-keepalive.md")" -ge 800 ]'
ck "anchors" 'grep -qE "file:|:[0-9]+" "$D/evidence/keepalive-audit.md" && grep -qE "file:|:[0-9]+|npm |node " "$D/CONSULT-keepalive.md"'
ck "sides" 'grep -qiE "plugin|插件" "$D/CONSULT-keepalive.md" && grep -qiE "hub" "$D/CONSULT-keepalive.md"'
ck "questions" 'grep -qE "待拍|问题|Q[0-9]|分歧" "$D/CONSULT-keepalive.md"'
exit $fail
