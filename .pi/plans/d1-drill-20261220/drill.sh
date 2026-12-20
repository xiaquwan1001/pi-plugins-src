#!/usr/bin/env bash
# D1 受控跨仓演练（隔离临时目录；可复跑）
#
# 范围：
#   - 所有运行期状态（HOME / PI_HUB_CONFIG_DIR / 会话库 / mailbox / auto state / taskboard state）
#     一律落在 `mktemp -d /tmp/d1-drill-XXXXXX` 下；
#   - 本地 `pi-hub` 源码按单进程启动（随机端口，绝不碰生产 6768 / systemd）；
#   - 只写 `.pi/plans/d1-drill-20261220/**` 与 `/tmp/**`；不 commit/tag/push。
#
# 用法：
#   bash .pi/plans/d1-drill-20261220/drill.sh
#   DRILL_KEEP=1 bash ...（保留 /tmp 现场）
#
# 退出码：0 = 正控 + 全部阴控通过；非 0 = 演练失败（如实记录，不伪造）。
set -uo pipefail

# 生产 HOME 快照必须在覆盖 HOME 之前取（隔离复核只读用）
REAL_HOME="${DRILL_REAL_HOME:-$HOME}"

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT" || exit 1
PLAN="$ROOT/.pi/plans/d1-drill-20261220"
EVID="$PLAN/evidence"
HELPERS="$PLAN/helpers"
HUB_REPO="${DRILL_HUB_REPO:-/home/xuqianhui/pi-hub}"
HUB_SERVER="$HUB_REPO/pi-hub-server"
mkdir -p "$EVID"

TMP="$(mktemp -d /tmp/d1-drill-XXXXXX)"
chmod 700 "$TMP"
echo "$TMP" > "$EVID/tmp-path.txt"
echo "DRILL_TMP=$TMP"

# 固定夹具 id（与 helpers/driver.mjs 一致）
ID_MAIN="11111111-1111-4111-8111-111111111111"
ID_INACTIVE="22222222-2222-4222-8222-222222222222"
ID_HANDED="33333333-3333-4333-8333-333333333333"
ID_OPTOUT="44444444-4444-4444-8444-444444444444"
ID_UNKNOWN="55555555-5555-4555-8555-555555555555"
ID_HANDED_CHILD="66666666-6666-4666-8666-666666666666"

# ---------- 隔离 env ----------
# 关键：宿主 agent 会话里带着生产 PI_HUB_URL/PI_HUB_TOKEN/PI_HUB_PORT/PI_HUB_EXTRA_SESSION_DIRS 等；
# 不清掉会把真实会话库/生产端点漏进演练。这里先全部剥掉，再显式注入隔离值。
for v in $(env | awk -F= '/^PI_[A-Za-z0-9_]+=/{print $1}'); do unset "$v"; done
for v in XDG_RUNTIME_DIR XDG_CONFIG_HOME XDG_CACHE_HOME; do unset "$v"; done
export DRILL_TMP="$TMP"
export DRILL_HUB_REPO="$HUB_REPO"
export DRILL_HUB_SERVER_SRC="$HUB_SERVER/src/server.mjs"
export DRILL_PLUGIN_ROOT="$ROOT"
export HOME="$TMP/home"
export PI_HUB_CONFIG_DIR="$TMP/hub-config"
export PI_HUB_UPLOAD_DIR="$TMP/uploads"
export PI_CODING_AGENT_DIR="$TMP/agent"
export PI_HUB_AGENT_DIR="$TMP/agent"
export PI_CODING_AGENT_SESSION_DIR="$TMP/sessions"
export PI_MAILBOX_DIR="$TMP/mailbox"
export PI_AUTO_AGENT_STATE="$TMP/auto"
export PI_SUBAGENT_RUNS_DIR="$TMP/subagent-runs"
export PI_TASKBOARD_STATE="$TMP/taskboard-state"
export XDG_RUNTIME_DIR="$TMP/runtime"
export XDG_CONFIG_HOME="$TMP/xdg-config"
export XDG_CACHE_HOME="$TMP/xdg-cache"
export PI_HUB_PI_BIN="$HELPERS/fake-pi.mjs"
export PI_HUB_EXTENSIONS="off"
export PI_MAILBOX_POLL_MS="0"
export DRILL_SPAWN_LOG="$TMP/spawn.log"
export DRILL_DRAIN_LOG="$TMP/drain.log"
export DRILL_MAILBOX_ENTRY="$ROOT/pi-mailbox/index.ts"
for d in "$HOME" "$PI_HUB_CONFIG_DIR" "$PI_HUB_UPLOAD_DIR" "$PI_CODING_AGENT_DIR" "$PI_CODING_AGENT_SESSION_DIR" "$PI_MAILBOX_DIR" "$PI_AUTO_AGENT_STATE" "$PI_SUBAGENT_RUNS_DIR" "$PI_TASKBOARD_STATE" "$XDG_RUNTIME_DIR" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$TMP/work/project"; do
  mkdir -p "$d"
done
chmod +x "$HELPERS/fake-pi.mjs" "$HELPERS/hub-runner.mjs" "$HELPERS/drain-once.mjs" "$HELPERS/driver.mjs" 2>/dev/null || true

# handoffs.json 夹具（hub 血缘读侧；在 hub 启动前写入临时 config dir，绝不碰生产）
cat > "$TMP/hub-config/handoffs.json" <<EOF
{
  "version": 1,
  "links": {
    "$ID_HANDED": {
      "handedOffTo": "$ID_HANDED_CHILD",
      "childRelation": "handoff",
      "relation": "handoff",
      "at": "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
    }
  }
}
EOF

# ---------- 生产隔离取证（只读） ----------
prod_fp() {
  local f
  f="$TMP/prod-token.sha"
  if [ -f "$REAL_HOME/.config/pi-hub/token" ]; then sha256sum "$REAL_HOME/.config/pi-hub/token" | awk '{print $1}'; else echo "absent"; fi
}
prod_handoffs_fp() {
  if [ -f "$REAL_HOME/.config/pi-hub/handoffs.json" ]; then sha256sum "$REAL_HOME/.config/pi-hub/handoffs.json" | awk '{print $1}'; else echo "absent"; fi
}
PROD_TOKEN_BEFORE="$(prod_fp)"
PROD_HANDOFFS_BEFORE="$(prod_handoffs_fp)"
{
  echo "background_time=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "drill_tmp=$TMP"
  echo "prod_token_sha256=$PROD_TOKEN_BEFORE"
  echo "prod_handoffs_sha256=$PROD_HANDOFFS_BEFORE"
  echo "prod_auto_files=$(find "$REAL_HOME/.pi/agent/state/auto" -type f 2>/dev/null | wc -l)"
  echo "prod_mailbox_pending=$(find "$REAL_HOME/.pi/agent/mailbox/pending" -type f 2>/dev/null | wc -l)"
} > "$EVID/production-isolation.log"

# ---------- hub h1..h5 本地源码实现检查（只读 + 隔离测试） ----------
IMPL_LOG="$EVID/hub-impl-check.log"
{
  echo "== hub source: $HUB_SERVER"
  echo "git_head=$(git -C "$HUB_SERVER" log --oneline -1 2>/dev/null | head -1)"
  echo "worktree_dirty=$(git -C "$HUB_SERVER" status --porcelain 2>/dev/null | wc -l)"
  echo "--- h1 markers (auto-status/registry/server) ---"
  grep -n "waitingGraceMs\|keepAlive\|activeExpectWakeOf\|parkedStateOf" "$HUB_SERVER/src/auto-status.mjs" "$HUB_SERVER/src/registry.mjs" | head -8
  echo "--- h3 markers (handoff idem key + retryable) ---"
  grep -n "briefHash\|retryable" "$HUB_SERVER/src/handoff.mjs" | head -6
  echo "--- h4 markers (waiting/expectWakeCount/waitingLive) ---"
  grep -n "waitingLive\|expectWakeCount\|waitingInfoOf" "$HUB_SERVER/src/server.mjs" | head -6
  echo "--- h5 fixtures ---"
  ls "$HUB_SERVER/test/keepalive-crossrepo-fixtures.mjs" "$HUB_SERVER/test/fixtures/keepalive-r2/manifest.json" 2>&1
  echo "--- D1 resumeOnly in hub source (expected absent at drill time) ---"
  grep -rn "resumeOnly" "$HUB_SERVER/src" "$HUB_SERVER/docs" 2>/dev/null || echo "NOT_IMPLEMENTED_IN_HUB_SOURCE"
  echo "--- selected hub tests (isolated temp) ---"
  for t in test/keepalive-crossrepo-fixtures.mjs test/waiting-grace-param.mjs test/observability-waiting.mjs; do
    out="$(cd "$HUB_SERVER" && timeout 180 node "$t" 2>&1)"; rc=$?
    echo "$t rc=$rc"
    echo "$out" | tail -3
  done
} > "$IMPL_LOG" 2>&1
echo "impl-check log -> $IMPL_LOG"

# ---------- 启动隔离本地 hub 单进程 ----------
HUB_LOG="$EVID/hub-server.log"
node "$HELPERS/hub-runner.mjs" > "$HUB_LOG" 2>&1 &
HUB_PID=$!
echo "hub_pid=$HUB_PID"
READY=0
for _ in $(seq 1 100); do
  [ -s "$TMP/hub-endpoint.json" ] && READY=1 && break
  if ! kill -0 "$HUB_PID" 2>/dev/null; then break; fi
  sleep 0.15
done
if [ "$READY" != "1" ]; then
  echo "FAIL hub failed to become ready (see $HUB_LOG)" | tee -a "$EVID/drill.log"
  cat "$HUB_LOG" | tail -40
  kill "$HUB_PID" 2>/dev/null || true
  echo "DRILL_RC=1"
  exit 1
fi
PORT="$(node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(j.port)' "$TMP/hub-endpoint.json")"
echo "hub_port=$PORT"
if [ "$PORT" = "6768" ]; then
  echo "FAIL hub bound production port 6768"
  kill "$HUB_PID" 2>/dev/null || true
  exit 1
fi

# ---------- 运行 driver ----------
DRIVER_LOG="$EVID/drill-run.log"
node "$HELPERS/driver.mjs" > "$DRIVER_LOG" 2>&1
DRIVER_RC=$?
echo "driver_rc=$DRIVER_RC"
cat "$DRIVER_LOG"

# ---------- 收尾：关 hub + 复制证据 ----------
kill "$HUB_PID" 2>/dev/null || true
for _ in $(seq 1 30); do kill -0 "$HUB_PID" 2>/dev/null || break; sleep 0.1; done
kill -9 "$HUB_PID" 2>/dev/null || true
# 收掉可能残留的假 pi 子进程（pid 取自隔离 spawn.log）
if [ -f "$TMP/spawn.log" ]; then
  node -e 'const fs=require("fs");for(const l of fs.readFileSync(process.argv[1],"utf8").split("\n")){if(!l.trim())continue;try{const p=JSON.parse(l).pid;if(Number.isInteger(p)&&p>0){try{process.kill(p,"SIGKILL")}catch{}}}catch{}}' "$TMP/spawn.log" 2>/dev/null || true
fi
if [ -f "$TMP/driver-summary.json" ]; then cp "$TMP/driver-summary.json" "$EVID/driver-summary.json"; fi
[ -f "$TMP/spawn.log" ] && cp "$TMP/spawn.log" "$EVID/spawn.log"
[ -f "$TMP/drain.log" ] && cp "$TMP/drain.log" "$EVID/drain.log"
[ -f "$TMP/hub-endpoint.json" ] && sed 's/"token": *"[^"]*"/"token": "<redacted>"/' "$TMP/hub-endpoint.json" > "$EVID/hub-endpoint.redacted.json"

# ---------- 隔离复核 ----------
ISO_RC=0
PROD_TOKEN_AFTER="$(prod_fp)"
PROD_HANDOFFS_AFTER="$(prod_handoffs_fp)"
{
  echo "== after =="
  echo "finished_time=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "prod_token_sha256=$PROD_TOKEN_AFTER (before=$PROD_TOKEN_BEFORE)"
  echo "prod_handoffs_sha256=$PROD_HANDOFFS_AFTER (before=$PROD_HANDOFFS_BEFORE)"
  echo "prod_auto_files=$(find "$REAL_HOME/.pi/agent/state/auto" -type f 2>/dev/null | wc -l)"
  echo "prod_mailbox_pending=$(find "$REAL_HOME/.pi/agent/mailbox/pending" -type f 2>/dev/null | wc -l)"
  echo "drill_port=$PORT (must != 6768)"
  for id in "$ID_MAIN" "$ID_INACTIVE" "$ID_HANDED" "$ID_OPTOUT" "$ID_UNKNOWN"; do
    f1="$REAL_HOME/.pi/agent/state/auto/waiting/by-session/$id.json"
    f2="$REAL_HOME/.pi/agent/mailbox/pending/$id"
    [ -e "$f1" ] && echo "LEAK_auto_waiting=$f1"
    [ -e "$f2" ] && echo "LEAK_mailbox_pending=$f2"
  done
} >> "$EVID/production-isolation.log" 2>&1
{
  echo "token_before=$PROD_TOKEN_BEFORE"
  echo "token_after=$PROD_TOKEN_AFTER"
  echo "handoffs_before=$PROD_HANDOFFS_BEFORE"
  echo "handoffs_after=$PROD_HANDOFFS_AFTER"
} > "$EVID/isolation-compare.log"
if [ "$PROD_TOKEN_BEFORE" != "$PROD_TOKEN_AFTER" ] || [ "$PROD_HANDOFFS_BEFORE" != "$PROD_HANDOFFS_AFTER" ]; then
  echo "FAIL production hub config changed during drill" | tee -a "$EVID/isolation-compare.log"
  ISO_RC=1
fi
if grep -q "^LEAK_" "$EVID/production-isolation.log"; then
  echo "FAIL production state leak detected" | tee -a "$EVID/isolation-compare.log"
  ISO_RC=1
fi

# 结果汇总
RC=0
[ "$DRIVER_RC" = "0" ] || RC=1
[ "$ISO_RC" = "0" ] || RC=1
{
  echo "drill.sh exit rc=$RC (driver_rc=$DRIVER_RC isolation_rc=$ISO_RC)"
  echo "tmp=$TMP"
  echo "hub_port=$PORT"
} > "$EVID/result.log"
echo "DRILL_RC=$RC"
if [ "${DRILL_KEEP:-0}" != "1" ]; then
  # 仅在成功时清理临时目录；失败保留现场便于复核
  if [ "$RC" = "0" ]; then rm -rf "$TMP"; echo "tmp cleaned (set DRILL_KEEP=1 to keep)"; else echo "tmp kept for postmortem: $TMP"; fi
fi
exit "$RC"
