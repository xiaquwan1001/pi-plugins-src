#!/usr/bin/env bash
# e1-surface —— expected-paths 全在盘上；审计未在计划目录外新增改动（预存脏工作树按 baseline-dirty 放行）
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
# 计划目录内不得有 expected-paths 未声明的文件（覆盖计划目录内新产品）
extra=$(cd "$R" && find . -type f | sed 's|^\./||' | sort | while read -r rel; do
  grep -qx -- ".pi/plans/intrusion-sharing-split-audit-20261219/$rel" "$f" || echo ".pi/plans/intrusion-sharing-split-audit-20261219/$rel"
done)
if [ -n "$extra" ]; then echo "FAIL 计划目录内有未声明文件："; echo "$extra" | head -20; exit 1; fi
# 当前计划目录外脏路径必须是审计开始时 baseline-dirty.txt 的子集（允许并发会话提交变少，不允许审计新增）
cur=$(cd "$REPO" && git status --porcelain -- . ':(exclude).pi/plans' | sed 's/^...//')
base=$(sed 's/^...//' "$R/baseline-dirty.txt" | sort)
new=$(comm -23 <(printf '%s\n' "$cur" | sed '/^$/d' | sort) <(printf '%s\n' "$base" | sed '/^$/d' | sort))
if [ -n "$new" ]; then echo "FAIL 计划目录外出现 baseline 之外的新改动："; echo "$new" | head -20; exit 1; fi
echo "PASS surface: 计划外无新增改动（预存基线 $(grep -c . "$R/baseline-dirty.txt") 条脏路径）"
