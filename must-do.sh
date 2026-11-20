#!/usr/bin/env bash
# must-do.sh —— 旧的「今日必做」清单维护（2026-11-21 起 run.sh **不再自动注入**）。
# 现在「明天拉哪些会话 + 每个会话做什么」写在 ~/.pi/boot-agents/projects.conf（pi-ctl plan 编辑）。
# 本文件保留兼容：清单照旧可增删，但不会再进任何会话的首条指令。
# 用法文字在下面的 usage() 里（-h/--help 直接打印它），改帮助请改 usage()，别只改这里。
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DIR="$HERE/must-do"
mkdir -p "$DIR"

usage() {
  cat <<'EOF'
用法（命令名 pi-add = ~/.local/bin/pi-add，本文件 must-do.sh 是实体）：
  pi-add "条目文字"            追加一条必做到目标日期文件（等价 add，默认命令）
  pi-add add "条目文字"        同上，显式写 add
  pi-add                       看「本轮实际会注入哪份」+ 内容（= show）
  pi-add next                  只打印目标日期文件的路径（target 同义）
  pi-add edit                  用 $EDITOR 打开目标日期文件（默认 zed --wait）
  pi-add edit YYYY-MM-DD       用 $EDITOR 打开指定日期文件
  pi-add show [YYYY-MM-DD]     看目标日期文件；给日期则看那一天
  pi-add date YYYY-MM-DD [子命令]
                               切到指定日期（后面接 add/edit/show，缺省 show）
  pi-add ls                    列出所有 must-do/*.md
  pi-add -h | --help           本帮助

目标日期判定：现在 < 12:00 → 今天；现在 ≥ 12:00 → 明天。
要覆盖就用 date 子命令显式指定。

注入规则（2026-11-21 起）：**不再自动注入任何会话**。
  要指定某项目会话做什么，写 projects.conf 的第三段（pi-ctl plan 编辑；pi-ctl plan list 查看）。
EOF
}

target_date() {
  if [ "$(date +%H)" -lt 12 ]; then date +%F; else date -d '+1 day' +%F; fi
}

# run.sh 的注入规则：今天 → 前 1/2/3 天，取第一个存在的
injected_file() {
  local i d
  for i in 0 1 2 3; do
    d="$(date -d "-$i day" +%F)"
    [ -s "$DIR/$d.md" ] && { printf '%s' "$DIR/$d.md"; return 0; }
  done
  return 1
}

DATE="$(target_date)"
DATE_EXPLICIT=0
for a in "$@"; do
  case "$a" in
    -h|--help) usage; exit 0 ;;
  esac
done
CMD="${1:-show}"
case "$CMD" in
  date) DATE="${2:?用法：pi-add date YYYY-MM-DD}"; CMD="${3:-show}"; DATE_EXPLICIT=1; shift 2 ;;
  # show/edit 可选第二参数指定日期（帮助里写了 show [日期]，2026-11-14 修正参数未被消费）
  show|edit) case "${2:-}" in
      [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) DATE="$2"; DATE_EXPLICIT=1; shift ;;
    esac ;;
  next|target|add|ls) ;;
  # 便于 alias（pi-add "..."）：第一个参数不是子命令就当 add
  *) set -- add "$@"; CMD="add" ;;
esac
FILE="$DIR/$DATE.md"

ensure_file() {
  [ -s "$FILE" ] && return 0
  cat >"$FILE" <<EOF
# 今日必做（$DATE）

> 每条写：目标 + 判据（命令/日志指针） + 入口路径。做不到要写阻塞原因，不许静默跳过。

EOF
}

case "$CMD" in
  next|target) echo "$FILE" ;;
  show)
    if [ "$DATE_EXPLICIT" = "1" ]; then
      if [ -s "$FILE" ]; then
        printf '目标日期文件：%s\n\n' "${FILE#$HERE/}"
        cat "$FILE"
      else
        printf '%s 不存在或为空\n' "${FILE#$HERE/}"
      fi
      exit 0
    fi
    if f="$(injected_file)"; then
      printf '本轮实际注入：%s\n（目标日期文件：%s）\n\n' "${f#$HERE/}" "${FILE#$HERE/}"
      cat "$f"
    else
      printf '本轮不会注入任何 must-do（%s 不存在，前 3 天也没有）\n' "${FILE#$HERE/}"
    fi ;;
  edit)
    ensure_file
    ed="${EDITOR:-${VISUAL:-zed}}"
    case "$(basename -- "$ed")" in
      zed|zeditor) "$ed" --wait "$FILE" ;;   # zed 默认异步返回；--wait 对齐 nano/vim 的阻塞语义
      *) "$ed" "$FILE" ;;
    esac ;;
  add)
    shift
    [ "$#" -gt 0 ] || { echo "用法：pi-add \"条目文字\"（或 must-do.sh add \"条目文字\"）" >&2; exit 2; }
    ensure_file
    printf -- '- %s\n' "$*" >>"$FILE"
    echo "已追加到 ${FILE#$HERE/}：- $*" ;;
  ls) ls -1 "$DIR"/*.md 2>/dev/null | sed "s|$DIR/||" || echo "（空）" ;;
  *) echo "未知子命令：$CMD（--help 看用法）" >&2; exit 2 ;;
esac
