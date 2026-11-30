#!/bin/bash
# dispatch-gate.sh —— 子代理派发的「波次去重 + 失败冷却」门（2026-11-20 新建）
#
# 为什么：2026-11-20 早间同一条任务在 4 个项目上被重派 3 波（06:13 网关 429 → 06:16 换模型
# → 06:21 主机 crash → 06:33 重启后再派），每波都是「主代理 + 2 子代理」，项目会话列表里
# 出现 7~8 个同名子代理会话（旧编排时代名 fabricagent-<repo>），被误判为「会话迁移 bug」。实际是重试放大。
#
# 用法（派发前/后各一次，key 用「项目:任务」稳定串）：
#   dispatch-gate.sh begin lob:cleanup-audit --run 2918deea
#   dispatch-gate.sh end   lob:cleanup-audit 429 --run 2918deea
#   dispatch-gate.sh check lob:cleanup-audit          # 只看，不占用
#   dispatch-gate.sh status
#
# 退出码：0 可派发 / 3 同 key 已有 RUNNING / 4 冷却中（打印还需等待秒数）/ 5 6h 内波次达上限
# 环境：DG_MAX_WAVES=4 DG_STALE=2700 DG_COOLDOWN_429=180 DG_COOLDOWN_FAIL=300 DG_COOLDOWN_CRASH=600
#       DG_STATE_DIR=~/.local/state/pi-boot-agents/dispatch
set -uo pipefail

STATE_DIR=${DG_STATE_DIR:-$HOME/.local/state/pi-boot-agents/dispatch}
MAX_WAVES=${DG_MAX_WAVES:-4}
STALE=${DG_STALE:-2700}                  # 无 end 的 begin 超过 45 min 视为陈旧（被 crash 掐死）
COOL_429=${DG_COOLDOWN_429:-180}         # 网关 all_deployments_in_cooldown 的等待
COOL_FAIL=${DG_COOLDOWN_FAIL:-300}
COOL_CRASH=${DG_COOLDOWN_CRASH:-600}
NOW=$(date +%s)
mkdir -p "$STATE_DIR"

die() { echo "dispatch-gate: $*" >&2; exit 2; }
sanitize() { printf '%s' "$1" | tr -c 'A-Za-z0-9._:-' '_'; }
file_of() { printf '%s/%s.jsonl' "$STATE_DIR" "$(sanitize "$1")"; }

with_lock() { # with_lock <cmd...>
  local lock="$STATE_DIR/.lock"
  { flock -w 10 9 || die "拿不到锁 $lock"; "$@"; } 9>"$lock"
}

# 从 jsonl 计算：RUNNING、冷却截止、近 6h 波次。输出 "running_ts cooldown_until waves"
analyze() {
  local f=$1 now=$NOW running=0 cooldown=0 waves=0 line ts ev st
  [[ -f $f ]] || { echo "0 0 0"; return; }
  while IFS= read -r line; do
    [[ -n $line ]] || continue
    ts=$(printf '%s' "$line" | sed -n 's/.*"ts":\([0-9]*\).*/\1/p')
    ev=$(printf '%s' "$line" | sed -n 's/.*"event":"\([a-z]*\)".*/\1/p')
    st=$(printf '%s' "$line" | sed -n 's/.*"status":"\([a-z0-9]*\)".*/\1/p')
    [[ -n $ts ]] || continue
    if [[ $ev == begin ]]; then
      (( now - ts <= 21600 )) && waves=$((waves+1))
      (( ts > running )) && running=$ts
    elif [[ $ev == end ]]; then
      (( ts >= running )) && running=0
      case $st in
        429)       (( ts + COOL_429  > cooldown )) && cooldown=$((ts + COOL_429));;
        crash)     (( ts + COOL_CRASH> cooldown )) && cooldown=$((ts + COOL_CRASH));;
        failed)    (( ts + COOL_FAIL > cooldown )) && cooldown=$((ts + COOL_FAIL));;
      esac
    fi
  done < "$f"
  echo "$running $cooldown $waves"
}

do_begin() {
  local key=$1 run=${2:-} f running cooldown waves
  f=$(file_of "$key")
  read -r running cooldown waves < <(analyze "$f")
  if (( running > 0 && NOW - running < STALE )); then
    echo "RUNNING key=$key since=$((NOW-running))s run=$run" >&2
    return 3
  fi
  if (( cooldown > NOW )); then
    echo "COOLDOWN key=$key wait=$((cooldown-NOW))s" >&2
    return 4
  fi
  if (( waves >= MAX_WAVES )); then
    echo "CAPPED key=$key waves=$waves/${MAX_WAVES} in 6h" >&2
    return 5
  fi
  printf '{"ts":%s,"event":"begin","key":"%s","run":"%s"}\n' "$NOW" "$key" "$run" >> "$f"
  echo "OK key=$key wave=$((waves+1))/${MAX_WAVES}"
  return 0
}

do_end() {
  local key=$1 status=$2 run=${3:-} f
  f=$(file_of "$key")
  case $status in
    429|failed|crash|ok|stopped) ;;
    *) die "end 的 status 只认 429|failed|crash|ok|stopped，收到: $status";;
  esac
  printf '{"ts":%s,"event":"end","key":"%s","status":"%s","run":"%s"}\n' "$NOW" "$key" "$status" "$run" >> "$f"
  echo "END key=$key status=$status"
}

do_check() {
  local key=$1 f running cooldown waves
  f=$(file_of "$key")
  read -r running cooldown waves < <(analyze "$f")
  if (( running > 0 && NOW - running < STALE )); then
    echo "RUNNING since=$((NOW-running))s"; return 3
  fi
  if (( cooldown > NOW )); then echo "COOLDOWN wait=$((cooldown-NOW))s"; return 4; fi
  if (( waves >= MAX_WAVES )); then echo "CAPPED waves=$waves/${MAX_WAVES}"; return 5; fi
  echo "OK waves=$waves/${MAX_WAVES}"; return 0
}

do_status() {
  local f key line
  shopt -s nullglob
  for f in "$STATE_DIR"/*.jsonl; do
    key=$(basename "$f" .jsonl)
    echo "== $key"
    tail -6 "$f"
  done
}

cmd=${1:-}
shift || true
[[ -n $cmd ]] || die "用法: $0 {begin <key> [--run R]|end <key> <status> [--run R]|check <key>|status}"
case $cmd in
  begin|end|check)
    key=${1:-}; shift || true
    [[ -n $key ]] || die "缺少 key"
    run=""; status=""
    while (($#)); do
      case $1 in
        --run) run=${2:-}; shift;;
        *) [[ -z $status ]] && status=$1;;
      esac
      shift
    done
    case $cmd in
      begin) with_lock do_begin "$key" "$run";;
      end)   [[ -n $status ]] || die "end 需要 status"; with_lock do_end "$key" "$status" "$run";;
      check) do_check "$key";;
    esac
    ;;
  status) do_status;;
  *) die "未知子命令: $cmd";;
esac
