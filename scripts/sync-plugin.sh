#!/usr/bin/env bash
# sync-plugin.sh —— 把一个本地插件工作区的最新 HEAD 快照进本仓 plugins/<name>。
#
# 背景（2026-12-05）：GitHub 只保留 pi-auto 一个自研插件仓，原独立仓已 archive。
# 本地开发仍在 ~/pi-plugins/<name> 的独立 git 工作区；改完后用本脚本刷新快照，
# 再在 pi-auto 仓里 commit/push（快照 = git archive HEAD，只含已提交内容）。
#
#   scripts/sync-plugin.sh pi-mailbox
#   scripts/sync-plugin.sh --all
#   scripts/sync-plugin.sh --list
set -uo pipefail

HERE="$(cd -- "$(dirname -- "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(cd -- "$HERE/.." && pwd)"
MANIFEST="$ROOT/plugins/MANIFEST.tsv"

declare -A SRC=(
  [pi-agent-handoff]="$HOME/pi-plugins/pi-agent-handoff"
  [pi-wechat-gateway]="$HOME/pi-plugins/pi-wechat-gateway"
  [pi-context-meter]="$HOME/pi-plugins/context-meter"
  [pi-file-write-guard]="$HOME/pi-plugins/pi-file-write-guard"
  [pi-review-chain]="$HOME/pi-plugins/pi-review-chain"
  [pi-sub-view]="$HOME/pi-plugins/pi-sub-view"
  [pi-session-lock]="$HOME/pi-plugins/pi-session-lock"
  [pi-mailbox]="$HOME/pi-plugins/pi-mailbox"
  [pi-web-search-local]="$HOME/pi-plugins/web-search"
  [pi-firefox-browser-prompt]="$HOME/pi-plugins/firefox-browser-prompt"
  [pi-sessions-index]="$HOME/pi-plugins/pi-sessions-index"
)

usage() {
  sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
  echo
  echo "可用：$(printf '%s\n' "${!SRC[@]}" | sort | tr '\n' ' ')"
}

sync_one() {
  local name="$1" src="${SRC[$1]:-}" dst="$ROOT/plugins/$1" commit
  [ -n "$src" ] || { echo "未知插件：$name" >&2; return 2; }
  [ -d "$src/.git" ] || { echo "本地仓不存在：$src" >&2; return 2; }
  commit="$(git -C "$src" rev-parse --short HEAD)"
  rm -rf "$dst"
  mkdir -p "$dst"
  git -C "$src" archive HEAD | tar -x -C "$dst"
  # 更新 MANIFEST 的 commit（无则追加）
  if [ -f "$MANIFEST" ]; then
    awk -F'\t' -v n="$name" -v c="$commit" '
      BEGIN{OFS="\t"}
      $1==n {$3=c; done=1}
      {print}
      END{if(!done) print n,"github.com/xiaquwan1001/pi-auto (plugins/" n ")",c,"源码快照"}
    ' "$MANIFEST" >"$MANIFEST.tmp" && mv "$MANIFEST.tmp" "$MANIFEST"
  fi
  echo "synced $name @ $commit -> plugins/$name"
}

case "${1:-}" in
  -h|--help|help) usage ;;
  --list|-l) printf '%s\n' "${!SRC[@]}" | sort ;;
  --all|-a)
    rc=0
    for n in $(printf '%s\n' "${!SRC[@]}" | sort); do sync_one "$n" || rc=$?; done
    exit "$rc" ;;
  "") usage; exit 2 ;;
  *) sync_one "$1" ;;
esac
