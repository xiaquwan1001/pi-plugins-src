#!/usr/bin/env bash
# 总管推送对账器：逐仓比较本地 HEAD 与各远端分支，标出「本地领先」并给出可安全快进的仓。
# 只读 + 可选 --push（先验 merge-base ancestor 才推，绝不做非快进）。
# 用法: push-audit.sh [--push] [repo ...]
set -u
PUSH=0
[ "${1:-}" = "--push" ] && { PUSH=1; shift; }
REPOS=("$@")
if [ ${#REPOS[@]} -eq 0 ]; then
  REPOS=(y700-elden limbus-auto lobcorp-remake-rs netease-mini-player)
fi

fail=0
for r in "${REPOS[@]}"; do
  d="$HOME/$r"
  [ -d "$d/.git" ] || { echo "SKIP $r（非 git 仓）"; continue; }
  b=$(git -C "$d" rev-parse --abbrev-ref HEAD)
  h=$(git -C "$d" rev-parse HEAD)
  hs=${h:0:8}
  dirty=$(git -C "$d" status --porcelain | wc -l)
  printf '%-24s %-8s %s dirty=%s\n' "$r" "$b" "$hs" "$dirty"
  for rem in $(git -C "$d" remote); do
    rhs=$(timeout 60 git -C "$d" ls-remote "$rem" "refs/heads/$b" 2>/dev/null | cut -f1)
    if [ -z "$rhs" ]; then
      # 区分「超时/网络」与「分支真不存在」
      if timeout 60 git -C "$d" ls-remote "$rem" >/dev/null 2>&1; then
        echo "  $rem: 远端可达但无 $b 分支（名不对？）"
      else
        echo "  $rem: **远端不可达**（网络超时/SSH 握手失败）→ 稍后重试，勿判成分叉"
        fail=1
      fi
      continue
    fi
    if [ "$rhs" = "$h" ]; then echo "  $rem: 一致 ${rhs:0:8}"; continue; fi
    if git -C "$d" merge-base --is-ancestor "$rhs" "$h"; then
      echo "  $rem: **本地领先** remote=${rhs:0:8}"
      fail=1
      if [ $PUSH -eq 1 ]; then
        if timeout 90 git -C "$d" push -q "$rem" "HEAD:$b" 2>&1 | tail -1; then
          now=$(timeout 60 git -C "$d" ls-remote "$rem" "refs/heads/$b" 2>/dev/null | cut -f1)
          [ "$now" = "$h" ] && echo "    → 已快进推送并复核一致" || { echo "    → 推送后复核不一致！"; fail=1; }
        else echo "    → 推送失败"; fi
      fi
    else
      echo "  $rem: **分叉**（remote=${rhs:0:8} 不是本地祖先）⇒ 需人工合并，勿盲推"
      fail=1
    fi
  done
done
echo "----"
[ $fail -eq 0 ] && echo "ALL IN SYNC" || echo "ATTENTION: 有仓未同步"
exit $fail
