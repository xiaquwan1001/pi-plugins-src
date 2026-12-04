#!/usr/bin/env bash
# load.sh —— 全局 CPU/内存负载探针：所有自动化会话共享同一个「该用多少线程」判据。
#
# 为什么有它：多个项目会话同时跑构建时，谁都不知道别人占了多少核，于是各自 `-j28` 互相踩。
# 判据（硬规则 17）：28 线程机器保留 2 个 P 核给交互 ⇒ 首页建议值上限 NPROC-2。
# 预约扣减（硬规则 18）：若有 `build-slot`（同目录 build-slot / ~/.local/bin/build-slot），
#   建议值再减去「别的项目已预约但还没把负载拉起来」的槽位，避免两个会话同时按满载起编。
#
# 用法：
#   load.sh                 人类可读报告（默认）
#   load.sh --brief         一行结论（给 agent / 脚本用；也写 logs/load.last）
#   load.sh --jobs          只打印建议并行度（整数）：make -j$(load.sh --jobs)
#   load.sh --json          JSON（给脚本解析；含 mem-slot 内存预算字段）
#   load.sh --wait [--max-load N] [--timeout S] [--poll S]
#                           等到 1 分钟负载 ≤ N 再返回 0；超时返回 1
#   load.sh -h|--help
#
# 退出码：0 = 正常（--wait: 等到）；1 = --wait 超时；2 = 参数错误。
# 外部调用一律套 timeout -k（硬规则 14）：`timeout -k 5 60 load.sh --wait --timeout 45`。
set -uo pipefail

HERE="$(cd -- "$(dirname -- "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"   # readlink -f：经 ~/.local/bin 符号链接调用也定位真实目录
LAST="$HERE/logs/load.last"
RESERVE_CORES=2          # 留给交互的 P 核（硬规则 17）
SLOT_SLACK=6             # 预约超出实测再多也只扣这么多（预约 =「即将开编」，不该把闲置机器算满载）
JOBS_FLOOR_OK_DIV=2      # 空闲(OK)时建议并行度下限 = NPROC/2
JOBS_FLOOR_BUSY_DIV=4    # 偏忙(BUSY)时下限 = NPROC/4
MEM_WARN_PCT=8           # 可用内存低于这个百分比就提示先别开大内存任务
SAMPLE_SEC=1

NPROC="$(nproc 2>/dev/null || echo 4)"
HZ="$(getconf CLK_TCK 2>/dev/null || echo 100)"
MAX_LOAD_DEFAULT=$(( NPROC > RESERVE_CORES ? NPROC - RESERVE_CORES : 1 ))

# build-slot 预约（可选依赖；没有脚本就退化为「无人预约」）
slot_probe() {
  local bin=""
  for c in "$HERE/build-slot" "$(command -v build-slot 2>/dev/null)"; do
    [ -n "$c" ] && [ -x "$c" ] && { bin="$c"; break; }
  done
  [ -n "$bin" ] || { echo "0 0"; return; }
  local used free
  used="$(timeout -k 2 5 "$bin" json 2>/dev/null | sed -n 's/.*"leased":\([0-9]*\).*/\1/p')"
  free="$(timeout -k 2 5 "$bin" json 2>/dev/null | sed -n 's/.*"free":\([0-9]*\).*/\1/p')"
  printf '%s %s\n' "${used:-0}" "${free:-$MAX_LOAD_DEFAULT}"
}
SLOT_USED=0
SLOT_FREE="$MAX_LOAD_DEFAULT"
read -r SLOT_USED SLOT_FREE <<< "$(slot_probe)"

# mem-slot 预约（可选依赖；没有脚本就退化为「只看物理可用」）
# 内存预算与 CPU 分开：CPU 满只是慢，内存满会整机停等（2026-11-26 rust-lld×14 事故）。
MEM_AVAIL_MB=0 MEM_BUDGET_MB=0 MEM_LEASED_MB=0 MEM_AVAIL_SLOT_MB=0 PSI_FULL10=0
mem_probe() {
  local bin=""
  for c in "$HERE/mem-slot" "$(command -v mem-slot 2>/dev/null)"; do
    [ -n "$c" ] && [ -x "$c" ] && { bin="$c"; break; }
  done
  [ -n "$bin" ] || return 0
  local j
  j="$(timeout -k 2 5 "$bin" json 2>/dev/null)" || return 0
  [ -n "$j" ] || return 0
  MEM_AVAIL_MB="$(printf '%s' "$j" | sed -n 's/.*"memAvailableMb":\([0-9]*\).*/\1/p')"
  MEM_BUDGET_MB="$(printf '%s' "$j" | sed -n 's/.*"budget":\([0-9]*\).*/\1/p')"
  MEM_LEASED_MB="$(printf '%s' "$j" | sed -n 's/.*"leased":\([0-9]*\).*/\1/p')"
  MEM_AVAIL_SLOT_MB="$(printf '%s' "$j" | sed -n 's/.*"avail":\([0-9]*\).*/\1/p')"
  PSI_FULL10="$(printf '%s' "$j" | sed -n 's/.*"psiFullAvg10":\([0-9.]*\).*/\1/p')"
}
mem_probe

usage() { sed -n '2,/^set -/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }

MODE=report
WAIT_MAX_LOAD="$MAX_LOAD_DEFAULT"
WAIT_TIMEOUT=900
WAIT_POLL=15
while [ "$#" -gt 0 ]; do
  case "$1" in
    --brief) MODE=brief ;;
    --jobs) MODE="jobs" ;;
    --json) MODE=json ;;
    --wait) MODE="wait" ;;
    --max-load) WAIT_MAX_LOAD="${2:-}"; shift || true ;;
    --timeout) WAIT_TIMEOUT="${2:-}"; shift || true ;;
    --poll) WAIT_POLL="${2:-}"; shift || true ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1（--brief / --jobs / --json / --wait / --help）" >&2; exit 2 ;;
  esac
  shift
done

# ---- 采样 ----
read -r load1 load5 load15 _ < /proc/loadavg

cpu_line() { awk '/^cpu /{printf "%s %s\n", $5+$6, $2+$3+$4+$5+$6+$7+$8+$9}' /proc/stat; }

proc_snap() { # <pid> → "utime stime"（/proc/pid/stat 的 14/15 字段）
  local st
  st="$(cat "/proc/$1/stat" 2>/dev/null)" || return 1
  # comm 里可能有空格/括号，取最后一个 ')' 之后的字段：$1=state(=f3) … $12=utime(f14)
  # shellcheck disable=SC2086
  set -- ${st##*') '}
  printf '%s %s\n' "${12:-0}" "${13:-0}"
}

mem_avail_pct() {
  awk '/MemTotal:/{t=$2} /MemAvailable:/{a=$2} END{if(t>0) printf "%d", a*100/t; else print 0}' /proc/meminfo
}

# 托管会话（自动拉起的 tmux 会话）
boot_sessions() { tmux ls -F '#{session_name}' 2>/dev/null | grep -E '^(boot|pi-auto)-' || true; }

sample() {
  local -A U0=() S0=()
  local -a cand=()
  local p u s d idle0 total0 idle1 total1 dtotal dbusy

  mapfile -t cand < <(ps -eo pid=,pcpu= --sort=-pcpu 2>/dev/null | awk 'NF>=2 && $1+0>0 {print $1}' | head -20)
  read -r idle0 total0 < <(cpu_line)
  for p in "${cand[@]}"; do
    read -r u s < <(proc_snap "$p") || continue
    U0[$p]="$u"; S0[$p]="$s"
  done
  sleep "$SAMPLE_SEC"
  read -r idle1 total1 < <(cpu_line)
  dtotal=$(( total1 - total0 )); dbusy=$(( dtotal - (idle1 - idle0) ))
  CPU_PCT=$(( dtotal > 0 ? dbusy * 100 / dtotal : 0 ))
  MEM_PCT="$(mem_avail_pct)"

  TOP_PID=""; TOP_PCT=""; TOP_CMD=""
  local i=0
  while read -r pct p cmd; do
    [ -n "${p:-}" ] || continue
    TOP_PID+="${p} "; TOP_PCT+="${pct} "; TOP_CMD+="${cmd} "
    i=$((i + 1)); [ "$i" -ge 5 ] && break
  done < <(
    for p in "${cand[@]}"; do
      read -r u s < <(proc_snap "$p") || continue
      d=$(( (u - ${U0[$p]:-0}) + (s - ${S0[$p]:-0}) ))
      [ "$d" -lt 0 ] && d=0
      printf '%s %s %s\n' "$(( d * 100 / (HZ * SAMPLE_SEC) ))" "$p" "$(ps -o comm= -p "$p" 2>/dev/null | tr -d ' ')"
    done | sort -rn | head -5
  )

  # 建议并行度：总核数 - 交互保留 - 其他人已占的核
  local other j
  other="$(awk -v l="$load1" 'BEGIN{printf "%d", (l==int(l) ? l : int(l)+1)}')"
  # 占用核数取「1 分钟负载」与「build-slot 已预约」的较大者（不叠加：已开跑的预约本身
  # 也会体现为负载，相加会把可用度算成三分之一）。
  # 预约要钳一下：预约比实测多出 SLOT_SLACK 以上，多半是僵尸/忘 drop 的槽位，
  # 这时只按 load1+SLOT_SLACK 扣，不把整台机器报成满（2026-12-01：26/26 预约 vs load1=1.8）。
  local slot_eff=$SLOT_USED
  if [ "$slot_eff" -gt $(( other + SLOT_SLACK )) ]; then
    slot_eff=$(( other + SLOT_SLACK )); SLOT_DIVERGED=1
  fi
  local occupied; occupied=$(( other > slot_eff ? other : slot_eff ))
  j=$(( NPROC - RESERVE_CORES - occupied ))

  # 状态（先算状态，再按状态套建议度下限）
  local l100 state
  l100="$(awk -v l="$load1" -v n="$NPROC" 'BEGIN{printf "%d", l*100/n}')"
  if [ "$l100" -lt 50 ]; then state=OK
  elif [ "$l100" -lt 85 ]; then state=BUSY
  else state=SATURATED
  fi

  # 下限：报「还能干多少」而不是「还剩几核」——OK 至少 NPROC/2，BUSY 至少 NPROC/4。
  # 直接报 -j1 会让 agent 误判「没 CPU，不能派子代理」（子代理几乎不吃 CPU，2026-12-01）。
  local jmin=1
  case "$state" in
    OK)   jmin=$(( NPROC / JOBS_FLOOR_OK_DIV )) ;;
    BUSY) jmin=$(( NPROC / JOBS_FLOOR_BUSY_DIV )) ;;
  esac
  [ "$jmin" -lt 2 ] && jmin=2
  [ "$j" -lt "$jmin" ] && j="$jmin"
  [ "$j" -lt 1 ] && j=1
  [ "$j" -gt "$MAX_LOAD_DEFAULT" ] && j="$MAX_LOAD_DEFAULT"
  JOBS="$j"
  STATE="$state"
  LOAD_PCT="$l100"
  SESSIONS="$(boot_sessions)"
  NSESS="$(printf '%s' "$SESSIONS" | grep -c . || true)"
}

advice() {
  case "$STATE" in
    OK)         printf '空闲：可用 -j%s，重活可直接开跑，也可并行派子代理（子代理几乎不吃 CPU）。' "$JOBS" ;;
    BUSY)       printf '偏忙：最多 -j%s；再开大任务前先 --wait，或只做单线程/轻量任务；派子代理不受限。' "$JOBS" ;;
    SATURATED)  printf '已饱和（%s%% 核负载）：现在是 -j%s 的余量，建议先 load.sh --wait --timeout 900，别开构建。' "$LOAD_PCT" "$JOBS" ;;
  esac
  if [ "${SLOT_USED:-0}" -gt 0 ]; then
    if [ "${SLOT_DIVERGED:-0}" -eq 1 ]; then
      printf ' 槽位：已预约 %s/%s，但与实测负载背离过多（多半是僵尸/忘 drop），本次按实测只扣 load1+%s；确认后 build-slot drop --force。' \
        "$SLOT_USED" "$MAX_LOAD_DEFAULT" "$SLOT_SLACK"
    else
      printf ' 槽位：已预约 %s/%s 线程（build-slot list 看是谁），本次建议最多 -j%s。' "$SLOT_USED" "$MAX_LOAD_DEFAULT" "$JOBS"
    fi
  fi
  if [ "${MEM_PCT:-100}" -lt "$MEM_WARN_PCT" ]; then
    printf ' 内存只剩 %s%%：先别开大内存任务（链接/模拟器/虚拟机）。' "$MEM_PCT"
  fi
  if [ "${MEM_BUDGET_MB:-0}" -gt 0 ]; then
    if [ "${MEM_AVAIL_SLOT_MB:-0}" -le 0 ]; then
      printf ' 内存预算：无余量（已预约 %s/%s MB）—— 勿起链接/模拟器/大测试，先 mem-slot pressure 看是谁。' \
        "$MEM_LEASED_MB" "$MEM_BUDGET_MB"
    else
      printf ' 内存：可申请 %s MB（已预约 %s/%s MB）；起大内存任务前 mem-slot take <项目>:<任务> --mb N。' \
        "$MEM_AVAIL_SLOT_MB" "$MEM_LEASED_MB" "$MEM_BUDGET_MB"
    fi
  fi
}

brief_line() {
  local tops=""
  local i
  for i in 0 1 2 3 4; do
    local p c
    p="$(printf '%s' "$TOP_PID" | cut -d' ' -f$((i + 1)))"
    c="$(printf '%s' "$TOP_CMD" | cut -d' ' -f$((i + 1)))"
    [ -n "$p" ] || break
    local pct
    pct="$(printf '%s' "$TOP_PCT" | cut -d' ' -f$((i + 1)))"
    tops+="${c:-?}(${pct}%) "
  done
  printf 'LOAD %s | %s核 load %s/%s/%s busy=%s%% mem可用=%s%% | 内存可申请=%sMB 预约=%s/%sMB PSI_full10=%s | 托管会话 %s | 建议 -j%s | 热点: %s| %s\n' \
    "$STATE" "$NPROC" "$load1" "$load5" "$load15" "$CPU_PCT" "$MEM_PCT" \
    "${MEM_AVAIL_SLOT_MB:-0}" "${MEM_LEASED_MB:-0}" "${MEM_BUDGET_MB:-0}" "${PSI_FULL10:-0}" \
    "$NSESS" "$JOBS" "${tops:-无 }" "$(advice)"
}

report() {
  echo "== 全局负载（$(date '+%F %T')，$(hostname)） =="
  echo "核心：$NPROC 线程（交互保留 $RESERVE_CORES）  负载：$load1 / $load5 / $load15（1/5/15 分钟）"
  echo "CPU 使用：${CPU_PCT}%   内存可用：${MEM_PCT}%   状态：$STATE（${LOAD_PCT}% 核负载）"
  echo "建议并行度：-j$JOBS（槽位已预约 ${SLOT_USED:-0}/${MAX_LOAD_DEFAULT}）"
  if [ "${MEM_BUDGET_MB:-0}" -gt 0 ]; then
    echo "内存预算：可申请 ${MEM_AVAIL_SLOT_MB}MB（已预约 ${MEM_LEASED_MB}/${MEM_BUDGET_MB}MB，物理可用 ${MEM_AVAIL_MB}MB，PSI full avg10=${PSI_FULL10:-0}）"
  fi
  echo "托管自动化会话：${NSESS:-0}"
  [ -n "$SESSIONS" ] && printf '%s\n' "$SESSIONS" | sed 's/^/  - /'
  echo "CPU 占用前 5（本秒实测）："
  local i
  for i in 0 1 2 3 4; do
    local p c pct
    p="$(printf '%s' "$TOP_PID" | cut -d' ' -f$((i + 1)))"
    [ -n "$p" ] || break
    c="$(printf '%s' "$TOP_CMD" | cut -d' ' -f$((i + 1)))"
    pct="$(printf '%s' "$TOP_PCT" | cut -d' ' -f$((i + 1)))"
    printf '  %-20s pid %-8s %s%%\n' "${c:-?}" "$p" "$pct"
  done
  echo "结论：$(advice)"
}

json_out() {
  local tops="[" i sep=""
  for i in 0 1 2 3 4; do
    local p c pct
    p="$(printf '%s' "$TOP_PID" | cut -d' ' -f$((i + 1)))"
    [ -n "$p" ] || break
    c="$(printf '%s' "$TOP_CMD" | cut -d' ' -f$((i + 1)))"
    pct="$(printf '%s' "$TOP_PCT" | cut -d' ' -f$((i + 1)))"
    tops+="${sep}{\"pid\":${p},\"comm\":\"${c:-?}\",\"cpuPct\":${pct:-0}}"
    sep=","
  done
  tops+="]"
  printf '{"ts":"%s","nproc":%s,"reserveCores":%s,"load1":%s,"load5":%s,"load15":%s,"cpuPct":%s,"memAvailPct":%s,"state":"%s","jobs":%s,"slotsUsed":%s,"slotsFree":%s,"memAvailMb":%s,"memAvailSlotMb":%s,"memLeasedMb":%s,"memBudgetMb":%s,"psiFullAvg10":%s,"managedSessions":%s,"top":%s}\n' \
    "$(date -Iseconds)" "$NPROC" "$RESERVE_CORES" "$load1" "$load5" "$load15" "$CPU_PCT" "$MEM_PCT" "$STATE" "$JOBS" "${SLOT_USED:-0}" "${SLOT_FREE:-$MAX_LOAD_DEFAULT}" \
    "${MEM_AVAIL_MB:-0}" "${MEM_AVAIL_SLOT_MB:-0}" "${MEM_LEASED_MB:-0}" "${MEM_BUDGET_MB:-0}" "${PSI_FULL10:-0}" \
    "${NSESS:-0}" "$tops"
}

# ---- --wait：等负载回落（给构建前用）----
if [ "$MODE" = wait ]; then
  deadline=$(( SECONDS + WAIT_TIMEOUT ))
  while :; do
    read -r l1 _ < /proc/loadavg
    if awk -v a="$l1" -v b="$WAIT_MAX_LOAD" 'BEGIN{exit !(a<=b)}'; then
      printf 'LOAD OK | load1=%s ≤ %s | 可以开跑（建议并行度用 load.sh --jobs 现取）\n' "$l1" "$WAIT_MAX_LOAD"
      exit 0
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      printf 'LOAD TIMEOUT | load1=%s > %s，等了 %ss；先做轻任务或申请人工\n' "$l1" "$WAIT_MAX_LOAD" "$WAIT_TIMEOUT"
      exit 1
    fi
    printf '等待负载回落：load1=%s > %s，%ss 后重试（剩余 %ss）\n' "$l1" "$WAIT_MAX_LOAD" "$WAIT_POLL" "$((deadline - SECONDS))"
    sleep "$WAIT_POLL"
  done
fi

sample

case "$MODE" in
  jobs)  printf '%s\n' "$JOBS" ;;
  json)  json_out ;;
  brief) brief_line | tee "$LAST" ;;
  *)     report | tee "$LAST" ;;
esac
exit 0
