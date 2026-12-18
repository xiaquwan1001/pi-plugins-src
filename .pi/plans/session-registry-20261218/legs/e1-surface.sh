#!/usr/bin/env bash
# e1-surface —— expected-paths.txt 每条声明的路径至少匹配盘上一个文件（支持通配与目录）。
set -u
R=$(cd -- "$(dirname -- "$0")/.." && pwd)
REPO=$(git -C "$R" rev-parse --show-toplevel 2>/dev/null) || REPO=$(cd -- "$R/../.." && pwd)
cd "$REPO" || exit 1
f="$R/expected-paths.txt"
[ -s "$f" ] || { echo "缺 expected-paths.txt 或为空"; exit 3; }
miss=0
while IFS= read -r p; do
  case "$p" in ''|'#'*) continue ;; esac
  if ! compgen -G "$p" >/dev/null 2>&1; then
    echo "缺路径 $p"; miss=1
  fi
done <"$f"
[ "$miss" -eq 0 ] || exit 1
echo "写面 $(grep -cvE '^\s*(#|$)' "$f") 条全在盘上"
