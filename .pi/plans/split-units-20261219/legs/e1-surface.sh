#!/usr/bin/env bash
# e1-surface —— expected-paths.txt 里每条路径都在盘上；清单缺失/为空 ⇒ SKIP（不是 PASS）。
set -u
R=$(cd -- "$(dirname -- "$0")/.." && pwd)
REPO=$(git -C "$R" rev-parse --show-toplevel 2>/dev/null) || REPO=$(cd -- "$R/../.." && pwd)
f="$R/expected-paths.txt"
[ -s "$f" ] || { echo "缺 expected-paths.txt 或为空 ⇒ 无可判面"; exit 3; }
miss=0
while IFS= read -r p; do
  case "$p" in ''|'#'*) continue ;; esac
  [ -e "$REPO/$p" ] || { echo "缺路径 $p"; miss=1; }
done <"$f"
[ "$miss" -eq 0 ] || exit 1
echo "写面 $(grep -cvE '^\s*(#|$)' "$f") 条全在盘上"
