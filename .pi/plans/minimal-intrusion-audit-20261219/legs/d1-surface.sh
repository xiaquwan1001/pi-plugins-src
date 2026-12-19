#!/usr/bin/env bash
# d1-surface —— expected-paths 全在盘上；且本计划目录之外产品代码零改动（只读审计）
set -u
R=$(cd -- "$(dirname -- "$0")/.." && pwd)
REPO=$(git -C "$R" rev-parse --show-toplevel 2>/dev/null) || REPO=$(cd -- "$R/../../.." && pwd)
f="$R/expected-paths.txt"
[ -s "$f" ] || { echo "缺 expected-paths.txt 或为空 ⇒ 无可判面"; exit 3; }
miss=0
while IFS= read -r p; do
  case "$p" in ''|'#'*) continue ;; esac
  [ -e "$REPO/$p" ] || { echo "缺路径 $p"; miss=1; }
done <"$f"
[ "$miss" -eq 0 ] || exit 1
echo "写面 $(grep -cvE '^\s*(#|$)' "$f") 条全在盘上"
# 只读核对：产品源码/配置/生成物不得有已跟踪改动（允许本计划目录下的新增/修改）
out=$(cd "$REPO" && git status --porcelain -- . ':(exclude).pi/plans')
if [ -n "$out" ]; then echo "FAIL 计划目录外有改动："; echo "$out" | head -20; exit 1; fi
# 已跟踪文件零改动（比 status 排除 .pi/plans 更严：任何 tracked 修改/删除都红）
tracked=$(cd "$REPO" && git diff --name-only)
if [ -n "$tracked" ]; then echo "FAIL 已跟踪文件有改动："; echo "$tracked" | head -20; exit 1; fi
echo "PASS read-only: 计划目录外零改动、已跟踪文件零修改"
