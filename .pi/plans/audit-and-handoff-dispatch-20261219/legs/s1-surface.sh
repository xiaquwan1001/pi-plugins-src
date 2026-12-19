#!/usr/bin/env bash
# s1-surface —— expected-paths 全在盘上；新改动全部在 expected-paths 内，未碰基线脏文件；script-exec-warn 已移除
set -u
R=$(cd -- "$(dirname -- "$0")/.." && pwd)
REPO=$(git -C "$R" rev-parse --show-toplevel 2>/dev/null) || REPO=$(cd -- "$R/../../.." && pwd)
f="$R/expected-paths.txt"
[ -s "$f" ] || { echo "缺 expected-paths.txt"; exit 3; }
miss=0
while IFS= read -r p; do
  case "$p" in ''|'#'*) continue ;; esac
  [ -e "$REPO/$p" ] || { echo "缺路径 $p"; miss=1; }
done <"$f"
[ "$miss" -eq 0 ] || exit 1
echo "写面 $(grep -cvE '^\s*(#|$)' "$f") 条全在盘上"
BASE="$R/baseline-dirty.txt"
BASE_TMP=$(mktemp)
sed 's/^...//' "$BASE" | sort > "$BASE_TMP"
in_expected() {
  local p="$1"
  while IFS= read -r e; do
    case "$e" in ''|'#'*) continue ;; esac
    case "$e" in */) case "$p" in "$e"*) return 0 ;; esac ;; *) [ "$p" = "$e" ] && return 0 ;; esac
  done <"$f"
  return 1
}
bad=""
while IFS= read -r line; do
  [ -n "$line" ] || continue
  p="${line:3}"
  if grep -qxF "$p" "$BASE_TMP"; then continue; fi
  in_expected "$p" || bad="$bad$p"$'\n'
done < <(cd "$REPO" && git status --porcelain -- . ':(exclude).pi/plans')
if [ -n "$bad" ]; then echo "FAIL 新改动不在 expected-paths："; printf '%s' "$bad" | head -20; exit 1; fi
badu=""
while IFS= read -r p; do
  [ -n "$p" ] || continue
  case "$p" in .pi/plans/*) continue ;; esac
  grep -qxF "$p" "$BASE_TMP" && continue
  in_expected "$p" || badu="$badu$p"$'\n'
done < <(cd "$REPO" && git status --porcelain --untracked-files=all -- . | awk '$1=="??"{print $2}')
rm -f "$BASE_TMP"
if [ -n "$badu" ]; then echo "FAIL 未跟踪新文件不在 expected-paths："; printf '%s' "$badu" | head -20; exit 1; fi
# script-exec-warn 扩展软链必须不存在（父会话已移除；源保留在 cross-project-gate）
if [ -e "$HOME/.pi/agent/extensions/script-exec-warn.ts" ] || [ -L "$HOME/.pi/agent/extensions/script-exec-warn.ts" ]; then
  echo "FAIL script-exec-warn.ts 软链仍存在"; exit 1
fi
echo "PASS surface: 新改动全在 expected-paths 内、未触碰基线脏文件、script-exec-warn 已移除"
