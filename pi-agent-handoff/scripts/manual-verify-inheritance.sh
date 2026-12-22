#!/usr/bin/env bash
#
# manual-verify-inheritance.sh —— ticket 02 的「真 Pi 生命周期」人工验证脚本。
#
# 为什么是人工脚本、不是自动化测试（三条硬约束，缺一不可）：
#   1. 继承只在 **工具通道**（`session_handoff`）上可证。`extensions/parts/commands.ts` 的
#      `attempt` 取自 `runtime.provider.pending()`，手敲 `/handoff-new` 不带 target，所以必须让
#      模型真的调一次 `session_handoff` 才会捕获目标配置 —— 这取决于模型的行为，无法在脚本里
#      确定性地触发。
#   2. 换会话只在 `ctx.mode === "tui"` 发生，需要真实 PTY；print/RPC 模式只会得到 not-tui 拒收。
#   3. 本构建 shell 是嵌套子 agent（`PI_SUBAGENT_*` 已置位），扩展在 `inChildProcess()` 早退，
#      这里驱动不了真实交接。
# 所以分工是：确定性的捕获/应用/验证/扣下证据由 harness 测试钉死
# （`test/inheritance.test.mjs` + `test/target-config.test.mjs`），真 Pi 端到端证据由本脚本在
# 人的交互终端里产生。**本脚本未在构建环境里跑过**（缺模型凭据 + 嵌套子 agent），见 ticket 状态行。
#
# 什么算证据（判据为什么长这样）：
#   `extensions/parts/events.ts` 只在 `setModel()` 返回 true 且 `getThinkingLevel()` 读回等于
#   submit 时捕获的 thinking 之后，才写一条 `config-applied` 审计行（带 `target` 与每维
#   provenance）。所以 `audit.log` 里出现一条 `config-applied` = 替换侧确实应用 **并** 读回了
#   继承的 model+thinking —— 无需新增任何状态文件。旧侧再经 `replacementCtx` getter 复核，漂移
#   则把 kickoff 整体扣下（ticket 02 基础版；完整编排归 ticket 03）。
#
# 用法：
#   bash scripts/manual-verify-inheritance.sh launch [--model <provider/id>] [--thinking <level>] [--dry-run]
#       剥离子 agent 环境变量后启动真实 pi TUI（加载本扩展、--no-mcp）。给一个 **非默认** 的
#       --model 才能证明「继承」而非「回落 Pi 默认值」。在 TUI 里提示模型用 `session_handoff`
#       交接一次，完成后 /quit，再运行 check。--dry-run 只打印将执行的命令、不启动。
#   bash scripts/manual-verify-inheritance.sh check
#       读 audit.log 里本次新增的内容，判定是否留下 config-applied：有 ⇒ PASS(0)，无 ⇒ FAIL(1)，
#       audit.log 不存在 ⇒ SKIP(77)。会打印证据行与最近的 dispatch/refuse/swapped 供归因。
#   bash scripts/manual-verify-inheritance.sh   （无参数 / -h / --help）
#       打印本用法。
#
# 三态退出码（与 scripts/gate-lib.sh 口径一致）：0 PASS / 1 FAIL / 77 SKIP。
set -uo pipefail

PKG_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXT="$PKG_ROOT/extensions/pi-agent-handoff.ts"
# 本次 launch 的 audit.log 字节偏移标记，供 check 只看本次新增（避免把旧 run 的 config-applied 误判成本次）。
# 标记按 agent 目录区分（放 /tmp，属临时产物、非包内状态文件）：同一目录 launch→check 共用同一标记，
# 换了 agent 目录则各用各的，避免跨目录读到过期偏移而误判。
marker_for() {
	printf '%s/pi-agent-handoff-inheritance.%s.offset\n' "${TMPDIR:-/tmp}" "$(printf '%s' "$1" | sed 's/[^A-Za-z0-9._-]/-/g')"
}
# 与 package.json 的 test 脚本同一组要剥掉的变量（inChildProcess 的六个 marker + 两个会话上下文变量）。
UNSET_ARGS=(-u PI_SUBAGENT_CHILD -u PI_SUBAGENT_DEPTH -u PI_SUBAGENT_PARENT_SESSION -u PI_SUBAGENT_RUN_ID -u PI_SUBAGENT_INDEX -u PI_ASYNC_NATIVE_RUNNER -u PI_FABRIC_DEPTH -u PI_FABRIC_AGENT_NAME)

usage() {
	# 用法文本＝头部注释块本身：从 shebang 之后到第一行代码为止（不绑定行号 ——
	# 头部怎么改，usage 都跟着走；空行视为注释块成员）。
	awk 'NR == 1 { next } /^#/ || /^[[:space:]]*$/ { print; next } { exit }' "$0"
}

# 与扩展的 agentDirFromEnv() 同口径解析 agent 目录：
# PI_CODING_AGENT_DIR trim 后非空则用它（字面 "~" 按 expandHome 展开成家目录），否则 <home>/.pi/agent。
resolve_agent_dir() {
	local raw="${PI_CODING_AGENT_DIR-}"
	local trimmed="${raw#"${raw%%[![:space:]]*}"}" # 去首空白
	trimmed="${trimmed%"${trimmed##*[![:space:]]}"}" # 去尾空白
	if [ "$trimmed" = "~" ]; then
		printf '%s\n' "${HOME:-/}"
		return 0
	fi
	if [ -n "$trimmed" ]; then
		printf '%s\n' "$trimmed"
		return 0
	fi
	printf '%s\n' "${HOME:-/}/.pi/agent"
}

cmd_launch() {
	local model="" thinking="high" dry=0
	while [ $# -gt 0 ]; do
		case "$1" in
			--model) model="$2"; shift 2 ;;
			--thinking) thinking="$2"; shift 2 ;;
			--dry-run) dry=1; shift ;;
			-h|--help) usage; exit 0 ;;
			*) echo "launch: 未知参数 $1（--model | --thinking | --dry-run）" >&2; exit 1 ;;
		esac
	done

	local agent_dir audit_log
	agent_dir="$(resolve_agent_dir)"
	audit_log="$agent_dir/state/agent-handoff/audit.log"

	# 记录当前 audit.log 字节数，check 据此只看本次新增（标记按 agent 目录区分）。
	local off marker
	marker="$(marker_for "$agent_dir")"
	off=0
	if [ -f "$audit_log" ]; then off=$(wc -c < "$audit_log" | tr -d '[:space:]'); fi
	printf '%s\n' "$off" > "$marker"

	local args=(--no-extensions -e "$EXT" --no-mcp --thinking "$thinking")
	if [ -n "$model" ]; then args+=(--model "$model"); fi

	echo "扩展:   $EXT"
	echo "agent:  $agent_dir"
	echo "audit:  $audit_log"
	if [ -z "$model" ]; then
		echo "提醒:   未给 --model —— pi 会用它的默认模型，无法区分「继承」与「回落默认」。"
		echo "        要证明继承，请传一个非默认模型，如 --model anthropic/claude-opus-4-1。"
	fi
	echo "步骤:   在 TUI 里提示模型用 session_handoff 交接一次（例如「把这项工作交接给新会话，"
	echo "        用 session_handoff 工具」），完成后 /quit，再运行: bash $0 check"
	echo "命令:"
	printf '  env %s %s %s\n' "${UNSET_ARGS[*]}" "${PI_BIN:-pi}" "${args[*]}"

	if [ "$dry" -eq 1 ]; then
		echo "(--dry-run：不启动)"
		exit 0
	fi

	if [ ! -t 1 ]; then
		echo "警告:   当前不是交互终端（TTY），TUI 可能无法正常渲染；请在真实终端里运行 launch。" >&2
	fi

	exec env "${UNSET_ARGS[@]}" "${PI_BIN:-pi}" "${args[@]}"
}

cmd_check() {
	local agent_dir audit_log
	agent_dir="$(resolve_agent_dir)"
	audit_log="$agent_dir/state/agent-handoff/audit.log"

	if [ ! -f "$audit_log" ]; then
		echo "SKIP: 没有 audit.log（${audit_log}）—— 还没跑过交接。先运行 launch 并在 TUI 里完成一次交接。" >&2
		exit 77
	fi

	# 本次新增内容：从本 agent 目录 launch 记的字节偏移之后；无标记则扫全文件（可能含旧 run）。
	local off marker
	marker="$(marker_for "$agent_dir")"
	off=0
	if [ -f "$marker" ]; then off=$(cat "$marker" | tr -d '[:space:]'); fi
	local new_content
	new_content="$(tail -c +$((off + 1)) "$audit_log")"

	local applied
	applied="$(printf '%s\n' "$new_content" | grep '"event":"config-applied"' || true)"
	if [ -n "$applied" ]; then
		echo "PASS: 本次交接留下了 config-applied —— 替换侧已应用并读回继承的 model+thinking。"
		echo "证据（最近一条 config-applied，含 target 与 provenance）:"
		printf '%s\n' "$applied" | tail -n 1
		echo "注意: config-applied 只证明「应用+验证」；旧侧 drift 扣下是静默的（audit 里无痕迹），"
		echo "      请在 TUI 里确认替换会话确实以 kickoff 开头（否则是旧侧扣下了）。"
		exit 0
	fi

	echo "FAIL: 本次没有 config-applied —— 继承未被应用/验证（绝不退化成 Pi 默认值）。" >&2
	echo "最近的 dispatch/refuse/swapped（供归因：被拒 config-unavailable，还是旧侧扣下 kickoff）:" >&2
	printf '%s\n' "$new_content" | grep -E '"event":"(dispatch|refuse|swapped)"' | tail -n 6 >&2 || echo "（无相关事件 —— 确认是否真的触发了一次交接）" >&2
	exit 1
}

case "${1:-}" in
	launch) shift; cmd_launch "$@" ;;
	check) shift; cmd_check "$@" ;;
	"" | -h | --help) usage; exit 0 ;;
	*) echo "未知子命令 ${1:-}（launch | check）" >&2; usage >&2; exit 1 ;;
esac
