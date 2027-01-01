/**
 * pi-agent-handoff 运行时状态：配置读取、去抖 store、进程内 provider 与换会话桥提示。
 *
 * 这些状态原先在入口模块顶层创建；拆到 parts 后仍由入口在模块顶层调用 `createHandoffRuntime()` 创建，
 * 每个入口实例（含测试用 query 缓存失效重载）各持一份，不在模块级共享可变状态。
 */
import type { HandoffConfig } from "../../src/config.ts";
import { inChildProcess, readConfig as readConfigFile, unattended } from "../../src/config.ts";
import { createLastHandoffStore, type LastHandoffSnapshot, type LastHandoffStore } from "../../src/last-handoff.ts";
import { createHandoffProvider, type HandoffProvider, type HandoffSubmitInput } from "../../src/provider.ts";
import { notifySwitchBridge as notifyBridge } from "../../src/switch-bridge.ts";
import { detectSubagentsSupport, type SubagentsSupport } from "../pi-subagents-support.ts";

export type Pending = {
	brief: string;
	goal?: string;
	from: string;
	briefFile?: string;
	/**
	 * The `last-handoff.json` state as it was before this attempt stamped the debounce clock. Recording the
	 * brief starts the window, so a swap that is cancelled or fails must roll back to this snapshot (not to
	 * the value it finds at swap time) or the documented "it can be retried" is a lie for 15 s.
	 * `fromSessionId` is part of it: rolling back `at` alone would record *this* session as the one that handed
	 * off 15 s/30 min ago and block the retry it just promised.
	 */
	debounceBefore: LastHandoffSnapshot;
};

/** 同一会话交接过就拒绝：换一次会话只会把刚建好的会话再换掉一次。 */
export const SAME_SESSION_REFUSAL =
	"本会话已经交接过（sessionId 相同），换会话不解决任何问题；确实要再交一次就 /reload 或开新会话";

type BridgeContext = {
	cwd: string;
	ui: { notify: (message: string, kind?: "warning" | "info" | "error") => void };
};

export type ToolSettlement = {
	toSessionId: string;
	oldStop?: string;
	cwd: string;
	sessionId?: string;
};

export type HandoffRuntime = {
	agentDir: string;
	stateDir: string;
	briefDir: string;
	lastHandoff: LastHandoffStore;
	provider: HandoffProvider;
	/** 本轮是否已经交接过（成功后置位，`before_agent_start` 与回滚清掉）。 */
	usedThisRun: boolean;
	/** 只在首次尝试时给纠错建议，避免模型反复照错误提示重交。失败不占成功名额。 */
	attemptedThisRun: boolean;
	/** One model-only correction. Never retain worker capabilities, signals or model choices. */
	modelCorrection?: {
		callId: string;
		sessionId: string;
		cwd: string;
		fields: Pick<HandoffSubmitInput, "brief" | "goal" | "done" | "todo" | "human" | "acceptance">;
	};
	readConfig(): HandoffConfig;
	/** Tool-path hub handoff waiting for its old turn's agent_settled audit. */
	toolSettlement?: ToolSettlement;
	notifySwitchBridge(
		ctx: BridgeContext,
		support?: SubagentsSupport,
		config?: HandoffConfig,
	): string | undefined;
};

export function createHandoffRuntime(options: {
	agentDir: string;
	stateDir: string;
	briefDir: string;
	configFile: string;
	lastHandoffFile: string;
}): HandoffRuntime {
	/** Reads `agent-handoff.json` (defaults for unknown/invalid fields, see `src/config.ts`). */
	const readConfig = (): HandoffConfig => readConfigFile(options.configFile);

	/**
	 * 去抖与同会话窗口的所有状态都在这一份 store 里（磁盘 `last-handoff.json` + 本实例的内存基线）。
	 *
	 * 为什么不能只靠内存：换会话（`/new`、交接本身、`/reload`）会重新实例化扩展，新实例从 0 起算，15 s
	 * 去抖对「刚换完会话马上再交接」等于不存在（交接 ping-pong）。记录形状/`cwd` 判据见 `src/last-handoff.ts`。
	 */
	const lastHandoff = createLastHandoffStore(options.lastHandoffFile);

	/**
	 * 交接的进程内服务（`src/provider.ts`）：能力查询 + 交棒提交 + pending 与兜底都在这里。
	 *
	 * 为什么放在入口装配：provider 需要本实例的 store（去抖/同会话窗）、配置与归档目录，而这三样都是
	 * 本扩展的进程级状态。外部调用方（pi-auto）通过 `globalThis[Symbol.for("pi.handoff.provider")]` 拿到它，
	 * 不需要 import 本包（没装本包时那次查找失败 = 没有交接能力，调用方退化成「写 brief + off」）。
	 */
	const provider: HandoffProvider = createHandoffProvider({
		store: lastHandoff,
		briefDir: options.briefDir,
		stateDir: options.stateDir,
		config: () => readConfig(),
		child: () => inChildProcess(),
	});

	/** One hint per process: `/reload` re-instantiates this module, which is the user asking for it. */
	let bridgeHintShown = false;

	/**
	 * Session-start advice: only for sessions where a handoff is actually unattended (pi-auto's auto mode,
	 * a boot-marked orchestrator session, or a project whose `last-handoff.json` says one already happened),
	 * and only when the installed pi-subagents cannot answer its own switch prompt. Never blocks anything.
	 */
	const notifySwitchBridge = (
		ctx: BridgeContext,
		support: SubagentsSupport = detectSubagentsSupport({ agentDir: options.agentDir }),
		config: HandoffConfig = readConfig(),
	): string | undefined => {
		if (bridgeHintShown) return undefined;
		const hint = notifyBridge(ctx, {
			stateDir: options.stateDir,
			support,
			config,
			// `speak: 没人在看交棒（或本项目刚交接过）`。用 `clock` 而不是 `at`：`last-handoff.json` 会被
			// `session_start` 的消费口删掉（交棒确认），而这个提示最该说话的就是「刚被交棒出来的会话」。
			speak: unattended() || lastHandoff.clock(ctx.cwd) !== 0,
		});
		if (hint) bridgeHintShown = true;
		return hint;
	};

	return {
		agentDir: options.agentDir,
		stateDir: options.stateDir,
		briefDir: options.briefDir,
		lastHandoff,
		provider,
		usedThisRun: false,
		attemptedThisRun: false,
		readConfig,
		toolSettlement: undefined,
		notifySwitchBridge,
	};
}
