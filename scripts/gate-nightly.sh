#!/usr/bin/env bash
# gate-nightly.sh —— 夜间收尾形态的验收门禁（P1 起）。
#
# 只回答一件事：**收尾能力是不是还住在该住的宿主里**，以及两套实现（bash / 扩展）有没有漂移。
#   A 段 = 静态不变量（改坏了就红）
#   S 段 = 分层自测（真跑一小段，含阴性对照）
# 退出码：0 全绿 / 1 有 FAIL / 2 环境不满足（诚实 SKIP，例如没有 node）
#
# 用法：scripts/gate-nightly.sh [--full]    --full 追加真机 RPC 冒烟（会起一个 pi 进程）
set -uo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
EXT_HOME="${PI_NIGHTLY_PLUGIN:-$HOME/pi-plugins/pi-nightly}"
CONF="$HERE/nightly.json"
FULL=0
[ "${1:-}" = "--full" ] && FULL=1

FAILS=0
SKIPS=0
pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; FAILS=$((FAILS + 1)); }
skip() { printf '  SKIP %s\n' "$1"; SKIPS=$((SKIPS + 1)); }

echo "== A 静态不变量 =="

# A1 时刻表：唯一来源 nightly.json，键与格式都对
if jq -e '
  (.notify|type=="string") and (.finalize|type=="string") and (.hardstop|type=="string")
  and (.break.weekday|type=="string") and (.break.weekend|type=="string")
  and (.weekend.finalize|type=="string") and (.weekend.hardstop|type=="string")
  and (.messages.notify|type=="string") and (.messages.finalize|type=="string") and (.messages.hardstop|type=="string")
' "$CONF" >/dev/null 2>&1; then
  pass "nightly.json 键齐全"
else
  fail "nightly.json 缺键或非法"
fi
if jq -r '[.notify,.finalize,.hardstop,.weekend.finalize,.weekend.hardstop,.break.weekday,.break.weekend][]' "$CONF" 2>/dev/null |
  grep -Evq '^([01][0-9]|2[0-4]):[0-5][0-9]$'; then
  fail "nightly.json 有非法时刻（要么 HH:MM，要么 24:00）"
else
  pass "nightly.json 时刻格式正确"
fi

# A2 不给 tmux 打键（注释不算）
if grep -rn "send-keys" --include="*.sh" --include="pi-orch" --exclude="gate-nightly.sh" "$HERE" 2>/dev/null | grep -v ':[0-9]*:[[:space:]]*#' | grep -q .; then
  fail "还有可执行的 tmux send-keys（会话内投递应走 mailbox）"
else
  pass "可执行代码里没有 tmux send-keys"
fi

# A3 旧的空闲启发式与断电前派生必须消失
if grep -rn "boot_night_targets\|BOOT_NIGHT_ACTIVE_MIN\|BOOT_FINALIZE_LEAD\|BOOT_HARD_STOP_LEAD" \
  --include="*.sh" --include="pi-orch" --exclude="gate-nightly.sh" "$HERE" 2>/dev/null | grep -v ':[0-9]*:[[:space:]]*#' | grep -q .; then
  fail "旧判据残留（boot_night_targets / BOOT_NIGHT_ACTIVE_MIN / *_LEAD）"
else
  pass "旧判据已删除"
fi

# A4 bash 语法
if bash -n "$HERE/lib.sh" && bash -n "$HERE/wrapup.sh" && bash -n "$HERE/pi-orch" && bash -n "$HERE/run.sh" && bash -n "$HERE/watchdog.sh"; then
  pass "lib/wrapup/pi-orch/run/watchdog 语法通过"
else
  fail "有脚本语法错误"
fi

# A5 扩展已注册（settings + registry）
if jq -r '.packages[]?' "$HOME/.pi/agent/settings.json" 2>/dev/null | grep -qx "../../pi-plugins/pi-nightly"; then
  pass "settings.json 已注册 pi-nightly"
else
  fail "settings.json 未注册 ../../pi-plugins/pi-nightly"
fi
if grep -q "^pi-nightly	" "$HOME/pi-plugins/registry.tsv" 2>/dev/null; then
  pass "registry.tsv 有 pi-nightly"
else
  fail "registry.tsv 缺 pi-nightly"
fi

# A6 timer 的注释指向唯一来源
if grep -q "nightly.json" "$HOME/.config/systemd/user/pi-nightly-wrapup.timer" 2>/dev/null; then
  pass "timer 注释指向 nightly.json"
else
  fail "timer 注释还指向旧常量"
fi

echo "== S 分层自测 =="

# S1 两套实现（bash / 扩展）今天的四个时刻必须逐字一致
if command -v node >/dev/null 2>&1 && [ -f "$EXT_HOME/extensions/pi-nightly.ts" ]; then
  bash_clocks="$(bash -c "set -u; . '$HERE/lib.sh'; printf '%s %s %s %s' \"\$(boot_notify_clock)\" \"\$(boot_finalize_clock)\" \"\$(boot_hard_stop_clock)\" \"\$(boot_break_clock)\"")"
  ext_clocks="$(node --input-type=module -e "
    import {loadConfig,timesFor,minutesToClock} from '$EXT_HOME/extensions/pi-nightly.ts';
    const t = timesFor(loadConfig(), new Date());
    console.log([minutesToClock(t.notify),minutesToClock(t.finalize),minutesToClock(t.hardstop),t.breakAt].join(' '));
  " 2>/dev/null)"
  if [ -n "$ext_clocks" ] && [ "$bash_clocks" = "$ext_clocks" ]; then
    pass "bash 与扩展今天时刻一致（$bash_clocks）"
  else
    fail "bash 与扩展时刻漂移：bash=[$bash_clocks] ext=[$ext_clocks]"
  fi
else
  skip "没有 node 或扩展目录，跳过双语时刻对照"
fi

# S2 inventory 去重（同一晚只落一份快照）
tmpstate="$(mktemp -d /tmp/pi-gate-nightly.XXXXXX)"
if XDG_STATE_HOME="$tmpstate" bash -c "
  set -u; . '$HERE/lib.sh'
  boot_nightly_done inventory && exit 11
  boot_nightly_mark inventory
  boot_nightly_done inventory || exit 12
  printf '{\"date\":\"2000-01-01\",\"inventory\":1}\n' > \"\$(boot_nightly_json)\"
  boot_nightly_done inventory && exit 13
  exit 0
" >/dev/null 2>&1; then
  pass "inventory 去重（同日命中、换日复位）"
else
  fail "inventory 去重逻辑坏了（rc=$?）"
fi
rm -rf "$tmpstate"

# S3 逐会话覆盖判据：新鲜心跳覆盖、陈旧心跳不覆盖
helpers="$(mktemp /tmp/pi-gate-helpers.XXXXXX)"
python3 - "$HERE/wrapup.sh" "$helpers" <<'PY'
import sys
src, out = sys.argv[1], sys.argv[2]
s = open(src).read()
a = s.index('nightly_hb_dir() {')
b = s.index('notify_projects() {')
open(out, 'w').write('boot_log(){ :; }\n' + s[a:b])
PY
hbt="$(mktemp -d /tmp/pi-gate-hb.XXXXXX)"
mkdir -p "$hbt/heartbeat"
printf '{"pid":111,"cwd":"/tmp/gate-proj"}\n' >"$hbt/heartbeat/111.json"
if PI_NIGHTLY_STATE_DIR="$hbt" bash -c ". '$helpers'; nightly_covers_pid 111 && nightly_covers_cwd /tmp/gate-proj && [ \"\$(nightly_covered_count)\" = 1 ] && ! nightly_covers_cwd /tmp/other"; then
  pass "新鲜心跳：按 pid/cwd 覆盖，计数 1"
else
  fail "新鲜心跳判据不对"
fi
touch -d '5 minutes ago' "$hbt/heartbeat/111.json"
if PI_NIGHTLY_STATE_DIR="$hbt" bash -c ". '$helpers'; ! nightly_covers_pid 111 && ! nightly_covers_cwd /tmp/gate-proj && [ \"\$(nightly_covered_count)\" = 0 ]"; then
  pass "陈旧心跳：不再覆盖（回退路径生效）"
else
  fail "陈旧心跳仍被当成覆盖"
fi
rm -rf "$hbt" "$helpers"

# S4 扩展自己的单测（含子代理零注册、幂等、wake）
if [ -d "$EXT_HOME" ] && command -v npm >/dev/null 2>&1; then
  if (cd "$EXT_HOME" && npm test >/tmp/pi-gate-npm.log 2>&1); then
    pass "pi-nightly npm test 全绿"
  else
    fail "pi-nightly npm test 有红（见 /tmp/pi-gate-npm.log）"
  fi
else
  skip "没有 npm 或扩展目录，跳过 npm test"
fi

# S5 真机冒烟（--full）：扩展能在真实 pi 进程里加载并算出 notify 阶段
if [ "$FULL" = "1" ]; then
  if [ -x "$HOME/.pi/agent/bin/pi" ]; then
    smoke="$(mktemp -d /tmp/pi-gate-smoke.XXXXXX)"
    out="$(cd "$smoke" && printf '%s\n' '{"id":"1","type":"get_state"}' |
      PI_NIGHTLY_STATE_DIR="$smoke/state" PI_NIGHTLY_DRY_RUN=1 \
      PI_NIGHTLY_NOW_MS="$(date -d 'tomorrow 23:05' +%s)000" \
      timeout -k 5 60 "$HOME/.pi/agent/bin/pi" --mode rpc --no-extensions \
        -e "$EXT_HOME/extensions/pi-nightly.ts" --session-dir "$smoke/sessions" \
        --no-skills --no-prompt-templates --no-context-files 2>/dev/null)"
    if printf '%s' "$out" | grep -q '"statusKey":"pi-nightly","statusText":"night notify"'; then
      if ls "$smoke"/state/wake/*.json >/dev/null 2>&1; then
        pass "RPC 冒烟：night notify + wake 落盘"
      else
        fail "RPC 冒烟有 notify 但没有 wake 文件"
      fi
    else
      fail "RPC 冒烟没看到 notify 状态"
    fi
    rm -rf "$smoke"
  else
    skip "找不到 pi 可执行文件，跳过 RPC 冒烟"
  fi
fi

echo
if [ "$FAILS" -gt 0 ]; then
  echo "gate-nightly: FAIL（$FAILS 项红，$SKIPS 项跳过）"
  exit 1
fi
echo "gate-nightly: PASS（0 红，$SKIPS 项跳过）"
exit 0
