#!/usr/bin/env bash
# B1 —— 自动化 boot + lobcorp 规划会话拉起：审计证据 + plugin/hub 两侧商议稿。
set -uo pipefail
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; cd "$ROOT" || exit 1
export D=".pi/plans/next-round-20261220"  # export: ck 用 bash -c 子壳
fail=0
ck() { if bash -c "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ck "audit-file" '[ -s "$D/evidence/boot-lobcorp-audit.md" ] && [ "$(wc -c < "$D/evidence/boot-lobcorp-audit.md")" -ge 800 ]'
ck "consult-file" '[ -s "$D/CONSULT-boot-lobcorp.md" ] && [ "$(wc -c < "$D/CONSULT-boot-lobcorp.md")" -ge 800 ]'
ck "lobcorp-boot" 'grep -qi "lobcorp" "$D/CONSULT-boot-lobcorp.md" && grep -qiE "boot|拉起|新会话" "$D/CONSULT-boot-lobcorp.md"'
ck "sides" 'grep -qiE "plugin|插件" "$D/CONSULT-boot-lobcorp.md" && grep -qiE "hub" "$D/CONSULT-boot-lobcorp.md"'
ck "anchors" 'grep -qE "file:|:[0-9]+|/home/|~/.config|systemctl|journalctl" "$D/evidence/boot-lobcorp-audit.md"'
ck "questions" 'grep -qE "待拍|问题|Q[0-9]|分歧" "$D/CONSULT-boot-lobcorp.md"'
exit $fail
