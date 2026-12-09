#!/usr/bin/env bash
# demo-shots.sh —— 重生成 6 个包的 docs/demo.png（A1-01..05）。
#
# 每张图都是真终端输出，但**环境是消毒的**：
#   - HOME / TMPDIR 指向 /tmp 下的演示目录，agentDir 只装本包，models.json 只有中性 `demo/demo-model`；
#   - 用 `env -i` 起子进程（本机的 PI_* / 代理 / keyring 环境一概不带进去），所以图里不会出现
#     真实家目录、私有 provider 池名、未发布的第三方扩展名；
#   - 唯一的外部依赖是一个本地假模型（127.0.0.1 上的最小 OpenAI 兼容 SSE 服务，固定回一句 `ready`），
#     TUI 截图里的「模型接着干」是它答的，不需要任何真凭据。
#
# 用法：bash .pi/bin/demo-shots.sh [pkg ...]     # 不给参数 = 全部 6 张
# 依赖：tmux、firefox、python3、tesseract（自检）、node（≥24，TUI 与 .ts 用例要用；见下 resolve_node）
# 产物：<repo>/<pkg>/docs/demo.png，尺寸/主题沿用 term-shot.py 的默认暗色（cols/rows 按内容定）。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SHOT="$ROOT/.pi/bin/term-shot.py"
DEMO_HOME="${PI_DEMO_HOME:-/tmp/pi-demo-home}"   # 演示用 HOME（图里出现的家目录就是这个）
DEMO_CWD="${PI_DEMO_CWD:-/tmp/pi-demo}"          # 演示用 cwd（TUI 底栏左边显示它）
AGENT_DIR="$DEMO_HOME/.pi/agent"

say() { printf '\n== %s\n' "$*"; }
die() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

# node ≥ 24 才带 TS 支持（pi-file-write-guard 的 test/*.ts 与 pi-wechat-gateway 的 .ts 入口都要它）。
# 先看 PATH 上的 node，再退回 pi 安装器铺的 node24（通用布局，不含用户名）。
resolve_node() {
  local c
  for c in "$(command -v node || true)" "$HOME/.local/share/pi-node/node24/bin/node" "$(command -v node24 || true)"; do
    [ -n "$c" ] && [ -x "$c" ] || continue
    if "$c" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
      printf '%s' "$c"; return 0
    fi
  done
  return 1
}
NODE="$(resolve_node)" || die "需要 node ≥ 24（TS 直跑）；PATH 上没有就装一个或设 PI_DEMO_NODE"
[ -n "${PI_DEMO_NODE:-}" ] && NODE="$PI_DEMO_NODE"
NODE_DIR="$(dirname "$NODE")"

# ───────────────────────────── 消毒环境 ─────────────────────────────
setup_env() {
  rm -rf "$DEMO_HOME" "$DEMO_CWD"
  mkdir -p "$AGENT_DIR" "$DEMO_HOME/tmp" "$DEMO_CWD"
  cat > "$DEMO_HOME/run.sh" <<EOF
#!/bin/sh
# 消毒执行器：子进程只看到这几个变量。少一个 PI_* 都可能把本机配置带进图里。
exec env -i \\
  PATH=$NODE_DIR:/usr/local/bin:/usr/bin:/bin \\
  HOME=$DEMO_HOME TMPDIR=$DEMO_HOME/tmp LANG=C.UTF-8 LC_ALL=C.UTF-8 TERM=xterm-256color \\
  NODE_OPTIONS=--disable-warning=ExperimentalWarning \\
  "\$@"
EOF
  chmod +x "$DEMO_HOME/run.sh"
}

# 中性模型目录：provider `demo` / 模型 `demo-model`。TUI 底栏与 /context 里出现的就只有这两个词。
write_models() {
  local port="$1"
  cat > "$AGENT_DIR/models.json" <<EOF
{
  "\$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "demo": {
      "baseUrl": "http://127.0.0.1:$port/v1",
      "api": "openai-completions",
      "apiKey": "demo",
      "models": [
        { "id": "demo-model", "input": ["text"], "contextWindow": 200000, "maxTokens": 32000 }
      ]
    }
  }
}
EOF
}

# 每张 TUI 图的 agentDir：只装这一个包（Extensions 段因此只剩本包），其余一律不装。
write_settings() {
  local pkg="$1"
  cat > "$AGENT_DIR/settings.json" <<EOF
{
  "theme": "dark",
  "defaultProvider": "demo",
  "defaultModel": "demo-model",
  "defaultThinkingLevel": "low",
  "packages": ["$ROOT/$pkg"]
}
EOF
}

# 本地假模型：任何请求都回一句固定文本（SSE）。只为让 TUI 走完一次真实回合，不联网、无凭据。
start_mock() {
  local port
  port="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')"
  cat > "$DEMO_HOME/mock-model.py" <<'PY'
#!/usr/bin/env python3
"""最小 OpenAI 兼容 /v1/chat/completions（SSE）：任何请求都回同一句话，供 demo 截图用。"""
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REPLY = "ready"


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        model = body.get("model", "demo-model")
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()

        def sse(obj):
            self.wfile.write(b"data: " + json.dumps(obj).encode() + b"\n\n")

        base = {"id": "chatcmpl-demo", "object": "chat.completion.chunk", "created": 0, "model": model}
        sse({**base, "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": None}]})
        sse({**base, "choices": [{"index": 0, "delta": {"content": REPLY}, "finish_reason": None}]})
        sse({**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]})
        sse({**base, "choices": [],
             "usage": {"prompt_tokens": 100, "completion_tokens": 5, "total_tokens": 105}})
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
  python3 "$DEMO_HOME/mock-model.py" "$port" &
  MOCK_PID=$!
  sleep 0.5
  write_models "$port"
}
stop_mock() { [ -n "${MOCK_PID:-}" ] && kill "$MOCK_PID" 2>/dev/null; MOCK_PID=""; }

# ───────────────────────────── 6 张图 ─────────────────────────────
shot_context_meter() {
  write_settings context-meter
  timeout -k 5 240 "$SHOT" --out "$ROOT/context-meter/docs/demo.png" \
    --title "pi-context-readout — /context" \
    --cmd "$DEMO_HOME/run.sh bash -lc 'cd $DEMO_CWD && exec $PI_BIN --no-session -n shot'" \
    --keys "<wait:3>
/context" --keys-delay 4 --settle 2 --timeout 60 --cols 110 --rows 24
}

shot_agent_handoff() {
  write_settings pi-agent-handoff
  # 新会话的第一条消息 = 包自己的 buildKickoff(brief)（brief + 「本会话由交接创建」尾巴），
  # 所以图里看到的字就是真交接会发的那段，不需要真跑一次换会话。
  local brief="目标：验证交接。背景：本会话由上一个会话通过 session_handoff 拉起，新会话看不到上文任何对话历史，只有这段 brief。待办：只回一句 ready 表示已读到 brief，不要调用任何工具；验收：出现 ready 即算交接成功。"
  "$DEMO_HOME/run.sh" env BRIEF="$brief" bash -lc \
    "cd $ROOT/pi-agent-handoff && node -e 'import(\"./src/brief.ts\").then((m)=>process.stdout.write(m.buildKickoff(process.env.BRIEF)))'" \
    > "$DEMO_HOME/kickoff.txt" || die "buildKickoff 生成失败"
  timeout -k 5 240 "$SHOT" --out "$ROOT/pi-agent-handoff/docs/demo.png" \
    --title "pi-agent-handoff — 交接后的新会话（brief 即首条消息）" \
    --cmd "$DEMO_HOME/run.sh bash -lc 'cd $DEMO_CWD && exec $PI_BIN -n shot \"\$(cat $DEMO_HOME/kickoff.txt)\"'" \
    --settle 3 --timeout 90 --cols 104 --rows 28
}

shot_file_write_guard() {
  local log="$DEMO_CWD/write-guard.log"
  timeout -k 5 300 "$SHOT" --out "$ROOT/pi-file-write-guard/docs/demo.png" \
    --title "pi-file-write-guard — 用例输出（npm test）" \
    --cmd "$DEMO_HOME/run.sh bash -lc 'cd $ROOT/pi-file-write-guard &&
      PI_WRITE_GUARD_LOG=$log npm test;
      echo;
      echo \"── 诊断日志（PI_WRITE_GUARD_LOG，去掉时间戳/pid）──\";
      sed -E \"s/^[^ ]+ pid=[0-9]+ //\" $log | grep -E \"warn-only|blocked\" | tail -6'" \
    --settle 1.5 --timeout 240 --cols 104 --rows 30
}

shot_mailbox() {
  timeout -k 5 120 "$SHOT" --out "$ROOT/pi-mailbox/docs/demo.png" \
    --title "mailbox-send — 名册与投递（--help）" \
    --cmd "$DEMO_HOME/run.sh bash -lc 'cd $ROOT && node pi-mailbox/bin/mailbox-send --help'" \
    --cols 116 --rows 20
}

shot_wechat_gateway() {
  timeout -k 5 120 "$SHOT" --out "$ROOT/pi-wechat-gateway/docs/demo.png" \
    --title "pi-wechat-gateway --help" \
    --cmd "$DEMO_HOME/run.sh bash -lc 'cd $ROOT && node pi-wechat-gateway/bin/pi-wechat-gateway.mjs --help'" \
    --cols 116 --rows 16
}

shot_web_search() {
  timeout -k 5 120 "$SHOT" --out "$ROOT/web-search/docs/demo.png" \
    --title "websearch providers" \
    --cmd "$DEMO_HOME/run.sh bash -lc 'cd $ROOT && node web-search/bin/websearch.mjs providers'" \
    --cols 118 --rows 14
}

# ───────────────────────────── 自检 ─────────────────────────────
# 口径与 gate.sh 的 A:png-ocr 同一组（真用户名那条判据只写在门里 —— 本脚本不进公开面，
# 但也不在这里重复账号名，免得扫描器把「本机数据」的帽子扣到判据身上）。
OCR_DENY='/home/|/Users/|pi-plugins|boot-agents|nudge\.sh|ustc-|@agentoon|@inobit|better-custom-provider|firefox-browser-prompt|session-lock|sudo-ttl|wxid_[A-Za-z0-9]{6,}'

ocr_selfcheck() {
  command -v tesseract >/dev/null 2>&1 || { echo "SKIP OCR 自检：无 tesseract"; return 0; }
  local pkg f rc=0 hits
  for pkg in "$@"; do
    f="$ROOT/$pkg/docs/demo.png"
    [ -f "$f" ] || continue
    hits="$(timeout -k 5 60 tesseract "$f" - 2>/dev/null | grep -nE "$OCR_DENY")"
    if [ -n "$hits" ]; then printf 'OCR 命中 %s:\n%s\n' "${f#$ROOT/}" "$hits" >&2; rc=1
    else printf 'OCR 干净 %s\n' "${f#$ROOT/}"; fi
  done
  return "$rc"
}

main() {
  local want=("$@") pkg
  [ ${#want[@]} -eq 0 ] && want=(context-meter pi-agent-handoff pi-file-write-guard pi-mailbox pi-wechat-gateway web-search)
  PI_BIN="$(command -v pi || true)"
  [ -n "$PI_BIN" ] || die "找不到 pi（TUI 两张图要用）"
  PI_BIN="$(readlink -f "$PI_BIN")"
  say "消毒环境 HOME=$DEMO_HOME cwd=$DEMO_CWD node=$NODE"
  setup_env
  start_mock
  trap 'stop_mock' EXIT
  for pkg in "${want[@]}"; do
    say "$pkg"
    case "$pkg" in
      context-meter) shot_context_meter ;;
      pi-agent-handoff) shot_agent_handoff ;;
      pi-file-write-guard) shot_file_write_guard ;;
      pi-mailbox) shot_mailbox ;;
      pi-wechat-gateway) shot_wechat_gateway ;;
      web-search) shot_web_search ;;
      *) die "未知包：$pkg" ;;
    esac
  done
  stop_mock
  say "OCR 自检"
  ocr_selfcheck "${want[@]}"
}

main "$@"
