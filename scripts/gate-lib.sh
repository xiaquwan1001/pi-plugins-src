# shellcheck shell=bash
# gate-lib.sh —— 各批 gate 共用的三态断言原语（`source` 用：不 cd、不跑命令、不改调用方变量）。
#
# 用法：
#   source "$ROOT/scripts/gate-lib.sh"
#   ok <id> [说明] / bad / skip / sec <段号> <标题>
#   finish "fast=1"            # 打印 SUMMARY（后缀是 k=v 对）并按三态退出：0 全过 / 1 有 FAIL / 77 只有 SKIP
#
# 可调（都在调用方或 lib 之后设，默认值够用）：GATE_ID_PREFIX 追加到 helper 自带 id 前（如 `B:` -> `B:pack:x`）、
# GATE_LABEL_WIDTH 标签宽度、GATE_LOG_PREFIX 日志名前缀、GATE_SETTINGS 被检查的 settings.json。
# 计数与日志都在 GATE_ 前缀变量里，重复 source 不清零。
# 日志落 `$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-*.out`：尊重 `TMPDIR`、带进程号 ⇒ 同门前缀并行跑两份不会互相覆盖。
GATE_TMP=${GATE_TMP:-${TMPDIR:-/tmp}}
GATE_RUN=${GATE_RUN:-$$}
GATE_PASS=${GATE_PASS:-0}
GATE_FAIL=${GATE_FAIL:-0}
GATE_SKIP=${GATE_SKIP:-0}
GATE_LABEL_WIDTH=${GATE_LABEL_WIDTH:-34}
GATE_LOG_PREFIX=${GATE_LOG_PREFIX:-gate}
GATE_ID_PREFIX=${GATE_ID_PREFIX:-}
GATE_KILL_AFTER=${GATE_KILL_AFTER:-20}
GATE_SETTINGS=${GATE_SETTINGS:-$HOME/.pi/agent/settings.json}
GATE_LOG=${GATE_LOG:-$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN.out}

ok(){   printf 'PASS %-*s %s\n' "$GATE_LABEL_WIDTH" "$1" "${2:-}"; GATE_PASS=$((GATE_PASS + 1)); }
bad(){  printf 'FAIL %-*s %s\n' "$GATE_LABEL_WIDTH" "$1" "${2:-}"; GATE_FAIL=$((GATE_FAIL + 1)); }
skip(){ printf 'SKIP %-*s %s\n' "$GATE_LABEL_WIDTH" "$1" "${2:-}"; GATE_SKIP=$((GATE_SKIP + 1)); }
sec(){  printf '\n[%s] %s\n' "$1" "$2"; }

# run_boxed <秒> <cmd...>：命令输出进 $GATE_LOG，返回真实退出码（timeout：124 超时 / 137 被 kill）。
# 外部命令一律走这里，保证没有任何一步能挂死 gate。
run_boxed(){
  local secs="$1"; shift
  timeout -k "$GATE_KILL_AFTER" "$secs" "$@" >"$GATE_LOG" 2>&1
}

# chk <id> <bash 片段>：片段退出 0 = PASS。
chk(){
  local id="$1"; shift
  GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-chk.out"
  if bash -c "$*" >"$GATE_LOG" 2>&1; then ok "$id"
  else bad "$id" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"; fi
}

# notgrep <id> <ERE> <路径...>：期望零命中。
notgrep(){
  local id="$1" pat="$2"; shift 2
  GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-grep.out"
  if grep -RInE "$pat" "$@" >"$GATE_LOG" 2>/dev/null; then
    bad "$id" "$(head -2 "$GATE_LOG" | tr '\n' ' ')"
  else ok "$id"; fi
}

# hasgrep <id> <ERE> <路径...>：期望至少一处命中。
hasgrep(){
  local id="$1" pat="$2"; shift 2
  GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-grep.out"
  if grep -RInE "$pat" "$@" >"$GATE_LOG" 2>/dev/null; then ok "$id" "$(head -1 "$GATE_LOG")"
  else bad "$id" "未命中 /$pat/"; fi
}

# hasgrep_code <id> <ERE> <路径...>：同 hasgrep，但**行首注释不算命中**（`#` / `//` / `*` / `<!--`）。
# 为什么单列一条：普通 hasgrep 能被「随手加一句提到该符号的注释」满足（第 8 轮 A2-08 实测有一条判据的
# 唯一命中就是注释）。判据关心的是代码里有这个符号时才用它，判据本来就是「文档里写了」的仍用 hasgrep。
hasgrep_code(){
  local id="$1" pat="$2"; shift 2
  GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-grep.out"
  local all
  all="$(grep -RInE "$pat" "$@" 2>/dev/null)"
  if [ -z "$all" ]; then bad "$id" "未命中 /$pat/"; return; fi
  printf '%s\n' "$all" | grep -vE '^([^:]*:)?[0-9]+:[[:space:]]*(#|//|\*|<!--)|^[[:space:]]*(#|//|\*|<!--)' >"$GATE_LOG"
  if [ -s "$GATE_LOG" ]; then ok "$id" "$(head -1 "$GATE_LOG")"
  else bad "$id" "只有注释命中 /$pat/（代码里没有）"; fi
}

# pkgtest <pkg> [script]：默认 npm test -w；给了 script 就走 npm run <script> -w。
pkgtest(){
  local pkg="$1" script="${2:-test}"
  if [ "$script" = "test" ]; then
    GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-test-$pkg.log"
    if run_boxed "${GATE_TEST_SECS:-420}" npm test -w "$pkg"; then
      ok "${GATE_ID_PREFIX}test:$pkg" "$(grep -E '^ℹ (tests|pass|fail)|OK' "$GATE_LOG" | tail -3 | tr '\n' ' ')"
    else bad "${GATE_ID_PREFIX}test:$pkg" "$(tail -3 "$GATE_LOG" | tr '\n' ' ')"; fi
  else
    GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-run-$pkg.log"
    if run_boxed "${GATE_TEST_SECS:-420}" npm run "$script" -w "$pkg"; then
      ok "${GATE_ID_PREFIX}run:$pkg:$script" "$(grep -E 'passed|OK|tests [0-9]+' "$GATE_LOG" | tail -2 | tr '\n' ' ')"
    else bad "${GATE_ID_PREFIX}run:$pkg:$script" "$(tail -3 "$GATE_LOG" | tr '\n' ' ')"; fi
  fi
}

# pack <pkg>：npm pack --dry-run -w（发布面 = 文件清单 + total files）。
pack(){
  local pkg="$1"
  GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-pack-$pkg.log"
  if run_boxed "${GATE_PACK_SECS:-180}" npm pack --dry-run -w "$pkg"; then
    ok "${GATE_ID_PREFIX}pack:$pkg" "$(grep -oE 'total files: [0-9]+' "$GATE_LOG" | tail -1)"
  else bad "${GATE_ID_PREFIX}pack:$pkg" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"; fi
}

# typecheck [id]：根仓 npm run typecheck。
typecheck(){
  local id="${1:-${GATE_ID_PREFIX}typecheck}"
  GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-typecheck.log"
  if run_boxed "${GATE_TYPECHECK_SECS:-900}" npm run typecheck; then ok "$id"
  else bad "$id" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"; fi
}

# contract [id]：tests/contracts/contract-check.mjs（monorepo 里能真跑，非 SKIP）。
contract(){
  local id="${1:-${GATE_ID_PREFIX}contract}"
  if [ ! -f tests/contracts/contract-check.mjs ]; then
    bad "$id" "缺 tests/contracts/contract-check.mjs"; return
  fi
  GATE_LOG="$GATE_TMP/$GATE_LOG_PREFIX-$GATE_RUN-contract.log"
  if run_boxed "${GATE_CONTRACT_SECS:-300}" node tests/contracts/contract-check.mjs; then
    ok "$id" "$(tail -1 "$GATE_LOG")"
  else bad "$id" "$(tail -2 "$GATE_LOG" | tr '\n' ' ')"; fi
}

# settings_wired <条目>：settings.json 的 packages 里是否有这条（纯判定，不计数；返回 0/1）。
settings_wired(){
  [ -f "$GATE_SETTINGS" ] || return 1
  grep -qF -- "$1" "$GATE_SETTINGS"
}

# finish [k=v ...]：SUMMARY + 三态退出。只跑出 SKIP（一个 PASS 都没有）按诚实 77 收，不伪装成功。
finish(){
  local extra="" kv
  for kv in "$@"; do extra="$extra $kv"; done
  printf '\nSUMMARY pass=%d fail=%d skip=%d%s\n' "$GATE_PASS" "$GATE_FAIL" "$GATE_SKIP" "$extra"
  [ "$GATE_FAIL" -ne 0 ] && exit 1
  [ "$GATE_PASS" -eq 0 ] && exit 77
  exit 0
}
