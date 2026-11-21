#!/usr/bin/env bash
# migrate-state.sh —— 把 boot-agents 旧的 12 种标记文件合并进 state/<会话>.json（2026-11-21）。
#
# 背景：lib.sh 的状态真值已改为每会话一个 JSON（字段见 boot_state_init）。本脚本一次性：
#   1. 扫旧文件（session.*.dir/.tag、sid.*、<tag>.<日期>、done.*、revive.*、capped.*、
#      skipped.*、userpi-skip.*、size.*、stale.*、nightly.*）→ 写入对应 JSON；
#   2. 旧文件移到 state/.migrated-<日期>/（保留可回滚，不直接删）；
#   3. 打印每个会话的迁移结果。
#
# 用法：
#   scripts/migrate-state.sh --dry-run   # 只打印会做什么
#   scripts/migrate-state.sh             # 执行
# 幂等：JSON 已有值时不覆盖（重跑安全）。
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=/dev/null
. "$HERE/lib.sh"

DRY=0
[ "${1:-}" = "--dry-run" ] && DRY=1
TODAY="$(date +%F)"
ARC="$BOOT_STATE_DIR/.migrated-$TODAY"
moved=0

say() { printf '%s\n' "$*"; }

# 已有 JSON 的字段优先；只有空值才填（幂等）
fill() { # <会话> <字段> <值>
  local s="$1" k="$2" v="$3" cur
  [ -n "$v" ] || return 0
  cur="$(boot_state_get "$s" "$k")"
  [ -n "$cur" ] && return 0
  [ "$DRY" = "1" ] && { say "  [dry] $s.$k=$v"; return 0; }
  boot_state_set "$s" "$k" "$v"
}

archive() { # <文件…>
  local f
  [ "$DRY" = "1" ] && { say "  [dry] 归档 $*"; return 0; }
  mkdir -p "$ARC"
  for f in "$@"; do [ -e "$f" ] && mv -f "$f" "$ARC/" && moved=$((moved + 1)); done
}

# ---- 1) 会话集合：凡在旧文件里出现过的会话名 ----
sessions="$(cd "$BOOT_STATE_DIR" || exit 1
  { ls session.*.dir 2>/dev/null | sed 's/^session\.//; s/\.dir$//'
    ls sid.* 2>/dev/null | grep -v '^sid-prev' | sed 's/^sid\.//'
    for f in *."$TODAY"; do
      case "${f%."$TODAY"}" in home|proj-*) head -1 "$f" 2>/dev/null ;; esac
    done
  } | sort -u)"

say "迁移 $TODAY：会话 $(printf '%s' "$sessions" | tr '\n' ' ')"
for s in $sessions; do
  [ -n "$s" ] || continue
  dir="$(head -1 "$BOOT_STATE_DIR/session.$s.dir" 2>/dev/null)"
  [ -n "$dir" ] || dir="$(boot_state_get "$s" dir)"
  [ -n "$dir" ] || dir="$HOME"
  tag="$(head -1 "$BOOT_STATE_DIR/session.$s.tag" 2>/dev/null)"
  [ -n "$tag" ] || tag="$(boot_session_tag_of "$s")"
  say "- $s（dir=$dir tag=$tag）"
  [ "$DRY" = "1" ] || boot_state_init "$s" "$dir" "$tag"

  fill "$s" sid "$(head -1 "$BOOT_STATE_DIR/sid.$s" 2>/dev/null)"
  fill "$s" sidPrev "$(head -1 "$BOOT_STATE_DIR/sid-prev.$s" 2>/dev/null)"

  # launched：最近一个 <tag>.<日期> 标记的日期
  rec="$(ls -1 "$BOOT_STATE_DIR/$tag".2026-* 2>/dev/null | sort | tail -1)"
  [ -n "$rec" ] && fill "$s" launched "${rec##*/.*.}"
  # done：最近一个 done.<日期>.<tag>
  rec="$(ls -1 "$BOOT_STATE_DIR"/done.*."$tag" 2>/dev/null | sort | tail -1)"
  if [ -n "$rec" ]; then
    d="${rec##*/done.}"; d="${d%.$tag}"; fill "$s" done "$d"
  fi

  # 当日计数（只有今天的旧文件有意义；日切会清零）
  fill "$s" reviveOk "$(cat "$BOOT_STATE_DIR/revive.$TODAY.$s" 2>/dev/null)"
  fill "$s" reviveFail "$(cat "$BOOT_STATE_DIR/revive-fail.$TODAY.$s" 2>/dev/null)"
  [ -f "$BOOT_STATE_DIR/capped.$TODAY.$s" ] && fill "$s" capped "$TODAY"
  [ -f "$BOOT_STATE_DIR/skipped.$TODAY.$s" ] && fill "$s" skip "$TODAY"
  [ -f "$BOOT_STATE_DIR/userpi-skip.$TODAY.$s" ] && fill "$s" userpiSkip "$TODAY"
  # size.<会话> = "<bytes> <ts>"
  sz="$(cat "$BOOT_STATE_DIR/size.$s" 2>/dev/null)"
  fill "$s" size "${sz%% *}"
  fill "$s" sizeTs "$(printf '%s' "$sz" | awk '{print $2}')"
  fill "$s" staleTs "$(cat "$BOOT_STATE_DIR/stale.$s" 2>/dev/null)"

  archive "$BOOT_STATE_DIR/session.$s.dir" "$BOOT_STATE_DIR/session.$s.tag" \
          "$BOOT_STATE_DIR/sid.$s" "$BOOT_STATE_DIR/sid-prev.$s" \
          "$BOOT_STATE_DIR/size.$s" "$BOOT_STATE_DIR/stale.$s" \
          "$BOOT_STATE_DIR/revive.$TODAY.$s" "$BOOT_STATE_DIR/revive-fail.$TODAY.$s" \
          "$BOOT_STATE_DIR/capped.$TODAY.$s" "$BOOT_STATE_DIR/skipped.$TODAY.$s" \
          "$BOOT_STATE_DIR/userpi-skip.$TODAY.$s"
done

# ---- 2) 夜间阶段去重 ----
for ph in notify finalize hardstop; do
  rec="$(ls -1 "$BOOT_STATE_DIR/nightly."*."$ph" 2>/dev/null | sort | tail -1)"
  if [ -n "$rec" ] && [ "${rec##*/nightly.}" ]; then
    d="${rec##*/nightly.}"; d="${d%.$ph}"
    [ "$d" = "$TODAY" ] && { [ "$DRY" = "1" ] && say "  [dry] nightly.$ph=1" || boot_nightly_mark "$ph"; }
    archive "$rec"
  fi
done

# ---- 3) 旧标记文件（全部日期）归档；保留 _nightly.json 与 .json ----
for f in "$BOOT_STATE_DIR"/*.2026-*; do
  [ -f "$f" ] || continue
  case "${f##*/}" in *.json) continue ;; esac
  archive "$f"
done

say "完成：归档 $moved 个旧文件 → ${ARC#$HOME/}"
[ "$DRY" = "1" ] && say "（dry-run，未改动）"
exit 0
