/**
 * pi-mailbox —— 让外部脚本（夜间收尾、watchdog、手工 nudge）能给**交互式** pi 会话递一句话，
 * 而不是只能在 tmux 里 send-keys 或弹一个 gnome 通知。
 *
 * 背景（2026-11-25）：外部收尾脚本 23:00 的收尾通知只对 tmux 托管会话
 * （`boot-*`）走 send-keys；用户自己在终端里开的 pi 会话它够不着，只能弹桌面通知提醒人。
 * 需求是「直接注入一条会话消息到那个 agent 窗口」。
 *
 * 机制（进程内插件 + 文件信箱，不依赖 tmux/tty/输入法）：
 *   1. 在线名册 `<mailboxRoot()>/presence/<pid>.json` 由 `pi-session-registry` 维护（2026-12-18 起
 *      本包不再是 presence 写方，只读名册做收件实例校验与 `/mailbox` 展示）。
 *   2. 外部脚本 `bin/mailbox-send`（Node）往 `<mailboxRoot()>/inbox/<pid>/` 落一个 JSON 文件。
 *   3. 本插件每 4s 扫自己的收件箱，读到就经 `injectUserMessage(pi, content, { deliverAs })` 注入 ——
 *      等同于用户自己敲这句话（会真正起一轮）。`content` 默认是正文纯字符串；消息带 `attachments[]`
 *      且其中有图片时变成 pi 原生 content 数组（`ImageContent`，不复制字节；见 `src/attachments.ts`）。
 *      `deliverAs` 默认 `"steer"`：忙时在**下一个窗口**
 *      （当前 assistant turn 的工具调用跑完、下一次 LLM 调用之前）就进上下文，不等 agent 收尾；
 *      需要「等这轮干完再说」的发送方写 `deliverAs: "followUp"`（见 `planDelivery()`）。
 *
 * 边界：
 *   - 只在有 UI 的会话注册（`tui` 与 `rpc`；pi-web 就是 rpc）；`pi -p` / `json` 模式不留名册。
 *   - 子代理进程默认不加载 ambient 扩展，因此天然收不到外部消息。
 *   - 自动化托管会话（被启动器拉起的 `boot-*` 会话）照样留名册（标 `boot: true`），但发送方默认跳过它们
 *     （那些会话走启动器自己的 tmux 通道，避免同一句话投递两次）。
 *   - 任何异常都吞掉并写 `mailbox/logs/error.log`：绝不因为信箱坏了影响会话本身。
 *
 * 文件布局（2026-12-07 审计 §2.4 从单文件 780 行拆出来）：
 *   `src/paths.mjs` 根与子目录（全是函数，调用点现取 env）· `src/presence.mjs` 名册只读面
 *   `src/delivery.ts` 投递决策与 drain · `src/gc.ts` 收件箱卫生与换会话扣件 · `src/log.mjs` 日志 + 原子轮转
 *   `src/contract.mjs` 对外纯 Node 面（出口 `pi-mailbox/contract`，邻居包 import 它而不是抄实现）。
 *   这四个是纯 JS + 手写同名 `.d.mts`：发布面要从 `node_modules` 被纯 Node import，Node 不剥离那儿的 `.ts`
 *   本文件只做扩展装配与事件；老名（`CONTRACT_VERSION` / `planDelivery` / `collectInboxGarbage`…）
 *   继续从这里 re-export，跨包用例与外部脚本不用改 import。
 *
 * 目录根与两类文件的字段表在 `docs/contract-mailbox.md`（contractVersion: 2）：根只由 `mailboxRoot()` 解析，
 * 写方（mailbox-send / wechat-gateway-cli / pi-session-lock+session-follow）+ 外部脚本都指向它；
 * pi-auto 2.0 起不再是写方（自唤醒走 pi.sendUserMessage），本文件里 `from: "pi-auto"` 的分支只服务旧版。
 *
 * 等待箱（keepalive-align-r2 Q6）：`--queue-if-offline` 落 pending 时写 `source:"mailbox"` 的 by-session waiting 条目
 * （写方在 `bin/mailbox-send`），本进程 `drain()` 认领 pending 时按 ref 撤（实现与依赖方向见 `src/delivery/pending.ts` 头注释）。
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { injectUserMessage } from "pi-session-inject";

import { buildUserContent } from "./src/attachments.ts";
import { CONTRACT_VERSION, readPresence, selfCheckMailbox } from "./src/contract.mjs";
import { drainInbox, isStaleCtx } from "./src/delivery.ts";
import { drainPendingForSession } from "./src/delivery/pending.ts";
import type { InstanceIdentity } from "./src/delivery.ts";
import { warnDeprecated } from "./src/deprecations.mjs";
import { dropStaleHandoffs, SESSION_REPLACEMENT_REASONS } from "./src/gc.ts";
import { logLine } from "./src/log.mjs";
import { ensureDirs, inboxRoot, logsDir, presenceDir } from "./src/paths.mjs";
import { listPresence } from "./src/presence.mjs";

// ── 兼容旧名：0.6.x 及以前这些都从 index.ts 导出（跨包用例 / 外部脚本按老名 import）。
//
// @deprecated 弃用 export:pi-mailbox-index-legacy-names
//   自 0.10.3 起弃用，计划 1.0.0 移除。改从 `pi-mailbox/contract` 导入（纯 Node 出口，邻居包本来就用它）。
//   为什么不能在这里运行时探测：ESM 导出是静态的，挂 getter/Proxy 会改变导出语义；所以告知靠
//   @deprecated（编辑器划波浪线）+ README 的「弃用与不兼容预告」表 + `src/deprecations.mjs` 的登记行。
export {
	CONTRACT_VERSION,
	MAILBOX_API_VERSION,
	atomicWriteJson,
	ensureDirs,
	expandHomeTilde,
	inboxRoot,
	logsDir,
	mailboxRoot,
	presenceDir,
	readPresence,
	rotateLog,
	selfCheckMailbox,
	writeMessage,
	writePresenceFile,
} from "./src/contract.mjs";
export {
	collectInboxGarbage,
	dropStaleHandoffs,
	isHandoffFromBeforeReplacement,
} from "./src/gc.ts";
export { isExpired, planDelivery, resolveDeliverAs } from "./src/delivery.ts";
export { collectPendingGarbage, drainPendingForSession } from "./src/delivery/pending.ts";
export type {
	DeliverAs,
	DeliveryPlan,
	InboxAttachment,
	InboxItem,
	InboxMessage,
	InstanceIdentity,
	WrongRecipientReason,
} from "./src/delivery.ts";
export { WRONG_RECIPIENT_REASONS, wrongRecipientReason } from "./src/delivery.ts";
export type { SelfCheckResult } from "./src/contract.mjs";

/** 轮询间隔默认值（毫秒）；`PI_MAILBOX_POLL_MS` 可覆盖，0 = 不装 `setInterval`。 */
const DEFAULT_POLL_MS = 4000;

/**
 * 注入总开关：`PI_MAILBOX_INJECT=off/0/false/no` 时 `drain()` 直接返回 0（不读 inbox、不投递、不写审计），
 * inbox 里的件原样保留，下一次开着启动仍会投递。默认开。
 */
function mailboxInjectEnabled(): boolean {
	const value = String(process.env.PI_MAILBOX_INJECT ?? "").trim().toLowerCase();
	return !["off", "0", "false", "no"].includes(value);
}

/** 统一静默开关：`PI_RUNTIME_QUIET=1/on/true/yes` 时不装定时器、也不自动 drain（显式 `/mailbox` 仍可用）。 */
function runtimeQuiet(): boolean {
	const value = String(process.env.PI_RUNTIME_QUIET ?? "").trim().toLowerCase();
	return ["1", "on", "true", "yes"].includes(value);
}

/** `PI_MAILBOX_POLL_MS`：非负整数才生效（0 = 不装定时器）；空/非法回默认 4000。 */
function pollIntervalMs(): number {
	const raw = String(process.env.PI_MAILBOX_POLL_MS ?? "").trim();
	if (!raw) return DEFAULT_POLL_MS;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : DEFAULT_POLL_MS;
}

/**
 * 冷启动时离线 pending 的投递宽限（毫秒）：默认 1000，0 = 立即 drain（旧行为）。
 *
 * 为什么不让 session_start 立刻把 pending 注入：不活跃会话被 hub 用户发言唤醒时，session_start
 * 先跑；立刻 drain pending 会先起一轮 run，紧随其后的用户 kickoff prompt 到 pi 时已 streaming、
 * 又没带 streamingBehavior，就被以 409 拒掉（2026-12-27 冷启动竞态）。宽限一拍让用户 kickoff
 * 先落地；宽限内用户先起 run 后，pending 件按自身 deliverAs（steer/followUp）排进队列而不是抢跑。
 */
const DEFAULT_STARTUP_PENDING_GRACE_MS = 1000;
function startupPendingGraceMs(): number {
	const raw = String(process.env.PI_MAILBOX_STARTUP_PENDING_GRACE_MS ?? "").trim();
	if (!raw) return DEFAULT_STARTUP_PENDING_GRACE_MS;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : DEFAULT_STARTUP_PENDING_GRACE_MS;
}

/** 当前交互会话的运行时状态；ticker 与事件共用这一份。 */
type MailboxState = {
	ctx?: ExtensionContext;
	startedAt: string;
	/**
	 * 本进程上一次「换会话实例」的时刻（`session_start` 且 `reason ∈ {new,fork}`，ISO）。
	 * 只有内容级守卫用：`kind:"handoff"` 件的 `ts` 早于它 ⇒ 那是上一会话的交接件。
	 */
	replacedAt?: string;
	inboxDir?: string;
	timer?: NodeJS.Timeout;
	/** 冷启动 pending 宽限定时器（见 startupPendingGraceMs）。 */
	startupTimer?: NodeJS.Timeout;
	delivered: number;
};

const state: MailboxState = { startedAt: new Date().toISOString(), delivered: 0 };

/** 会话被替换/重载后旧 ctx 会失效：立刻摘掉 timer 与收件箱引用，别每 2.5s 写一条错误。 */
function teardown(reason: string): void {
	if (state.timer) {
		clearInterval(state.timer);
		state.timer = undefined;
	}
	if (state.startupTimer) {
		clearTimeout(state.startupTimer);
		state.startupTimer = undefined;
	}
	state.inboxDir = undefined;
	state.ctx = undefined;
	logLine("teardown", { reason });
}

/**
 * 本会话**实例**的身份（读侧收件校验用：`wrongRecipientReason()` 拿它判「这条件是不是给我的」）。
 *
 * 每次 drain 现取：`/new`、`fork`、`resume` 之后 ctx 会换会话实例，缓存 sessionId 就等于把旧实例的身份
 * 一直用到进程退出（这正是「同 pid 换实例后旧件照投」那条链路的成因）。
 * `labels` 用**名册里那份**：发送方就是按名册选的收件人，读方拿另一份（env/文件现算）会出现「发时算得出、
 * 收时算不出」的摇摆；名册读不到就只校验 pid/sessionId（标签那一层 fail-open）。
 * `PI_MAILBOX_INSTANCE_GUARD=0` 是运行期 kill switch：返回 undefined ⇒ drainInbox 完全不校验（退化为旧口径）。
 */
function currentSelfIdentity(): InstanceIdentity | undefined {
	if (String(process.env.PI_MAILBOX_INSTANCE_GUARD ?? "").trim() === "0") {
		warnDeprecated("env:PI_MAILBOX_INSTANCE_GUARD=0");
		return undefined;
	}
	const ctx = state.ctx;
	if (!ctx) return undefined;
	let labels: string[] | undefined;
	try {
		const entry = readPresence(process.pid);
		if (Array.isArray(entry?.labels)) labels = entry.labels.filter((v): v is string => typeof v === "string");
	} catch {
		/* 名册读不到：只按 pid/sessionId 校验 */
	}
	return { pid: process.pid, sessionId: ctx.sessionManager.getSessionId() ?? null, labels };
}

/** 扫自己的收件箱并注入；`src/delivery.ts` 只认收到的回调，不认识 pi 的 API。 */
function drain(pi: ExtensionAPI, opts: { pending?: boolean } = {}): number {
	if (!mailboxInjectEnabled()) return 0;
	const inboxDir = state.inboxDir;
	if (!inboxDir) return 0;
	// C2：先把 pending/<本 sessionId>/ 原子认领到 inbox/<pid>/（session_start 与 tick 同一入口）；
	// 认领成功（或重复丢弃）的件由 drainPendingForSession 按 (source:"mailbox", ref:id) 撤 waiting 条目（Q6）。
	if (opts.pending !== false) {
		try {
			const sessionId = state.ctx?.sessionManager?.getSessionId?.() ?? null;
			drainPendingForSession({ sessionId, inboxDir });
		} catch (error) {
			logLine("error", { where: "pending-drain", error: String(error) });
		}
	}
	return drainInbox({
		inboxDir,
		replacedAt: state.replacedAt,
		self: currentSelfIdentity(),
		// This identity remains necessary even when legacy recipient pinning is disabled.
		sessionId: state.ctx?.sessionManager?.getSessionId?.(),
		// 无附件时 `buildUserContent()` 原样返回字符串（与改动前一字不差）；有图片才变成 pi 原生
		// content 数组（`[{type:"text"}, {type:"image",data,mimeType}]`），非图片只追加 `[附件] <path>`。
		// 返回值要交出去（不是丢弃语句）：宿主若改成返回 promise，`drainInbox()` 靠它判「投递未定论」。
		send: (text, attachments, deliverAs) =>
			injectUserMessage(pi, buildUserContent(text, attachments), { deliverAs }) as void | Promise<void>,
		onDelivered: () => {
			state.delivered += 1;
		},
		onStaleContext: () => teardown("stale-ctx:sendUserMessage"),
		// 异步投递失败已死信（`src/delivery.ts` 的 `deadLetterRejected()`）：把失败推到人能看见的地方。
		// 这条消息不会自动重试，所以不能只靠日志；没有 UI（或 ctx 已拆）时只剩 `error.log`。
		onRejected: (file, error) => {
			try {
				state.ctx?.ui.notify(`信箱投递失败，已留证 .rejected：${file}（${String(error)}）`, "error");
			} catch {
				/* notify 本身失败不再追：error.log 里已有这件文件的记录 */
			}
		},
	});
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (event, ctx) => {
		// 交互会话才参与：TUI 与 RPC（pi-web 就是 rpc 模式）。
		// 2026-12-04 之前的 `mode !== "tui"` 会让 pi-web 会话永远不进名册，
		// 微信网关的路由因此只能落 pending（「发了没反应」）。
		if (!ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return;
		try {
			ensureDirs();
			// 契约自检：只在这里报一次，绝不抛（信箱坏了不能影响会话本身）
			const check = selfCheckMailbox();
			// 版本漂移/兼容期旧写方只算提示：每次 reload 都弹窗等于把「响亮失败」降级成噪声。
			if (check.notes.length) {
				logLine("contract-selfcheck-note", { where: "contract-selfcheck", contractVersion: CONTRACT_VERSION, notes: check.notes.slice(0, 20) });
			}
			if (!check.ok) {
				logLine("error", { where: "contract-selfcheck", contractVersion: CONTRACT_VERSION, problems: check.problems.slice(0, 20) });
				try {
					const more = check.problems.length > 3 ? ` …（共 ${check.problems.length} 项，详见 ${path.join(logsDir(), "error.log")}）` : "";
					ctx.ui.notify(`pi-mailbox 契约自检未通过（contractVersion=${CONTRACT_VERSION}）：${check.problems.slice(0, 3).join("；")}${more}`, "warning");
				} catch {
					/* notify 本身失败也不再追 */
				}
			}
			state.ctx = ctx;
			state.startedAt = new Date().toISOString();
			// 换会话实例（`/new`、fork）的时刻：drainInbox() 的内容级守卫拿它判「这条交接件是不是
			// 上一会话留下的」。`startup`/`reload`/`resume` 不是换会话，不设（也不清：同一进程里
			// 之前那次换会话的时刻仍是有效的分界）。
			if (SESSION_REPLACEMENT_REASONS.has(String(event?.reason ?? ""))) state.replacedAt = state.startedAt;
			state.inboxDir = path.join(inboxRoot(), String(process.pid));
			fs.mkdirSync(state.inboxDir, { recursive: true });
			// 读方语义 7：换会话（/new、fork）时先扣下上一会话残留的 pi-auto 交接件 ——
			// 必须在下面的 drain() 之前，否则同一次 session_start 就把它投出去了。
			dropStaleHandoffs(state.inboxDir, event?.reason);

			// 静默（PI_RUNTIME_QUIET）与注入关闭（PI_MAILBOX_INJECT）都不装定时器；显式 /mailbox 不受影响。
			const quiet = runtimeQuiet();
			const inject = mailboxInjectEnabled();
			const pollMs = pollIntervalMs();
			if (!quiet && inject && pollMs > 0) {
				state.timer ??= setInterval(() => {
					try {
						drain(pi);
					} catch (error) {
						logLine("error", { where: "tick", error: String(error) });
					}
				}, pollMs);
				state.timer.unref?.();
			}

			if (!quiet) {
				// 启动前落在 inbox 里的消息立刻投递；离线 pending 延后宽限一拍，别抢用户 kickoff 先起 run。
				drain(pi, { pending: false });
				if (inject) {
					const grace = startupPendingGraceMs();
					if (grace <= 0) {
						drain(pi);
					} else {
						if (state.startupTimer) clearTimeout(state.startupTimer);
						state.startupTimer = setTimeout(() => {
							state.startupTimer = undefined;
							try {
								drain(pi);
							} catch (error) {
								logLine("error", { where: "startup-pending-drain", error: String(error) });
							}
						}, grace);
						state.startupTimer.unref?.();
					}
				}
			}
			logLine("presence", { pid: process.pid, cwd: ctx.cwd, mode: ctx.mode });
		} catch (error) {
			logLine("error", { where: "session_start", error: String(error) });
		}
	});

	// sessionId/sessionFile 变了（/resume、改名、切目录）就换 ctx 引用（收件实例校验按新 ctx 现取）
	pi.on("session_info_changed", (_event, ctx) => {
		state.ctx = ctx;
	});

	// 透传宿主给的原因（`reload` / `quit` / `new` / `fork`…）：恒写 "shutdown" 会让 teardown.log
	// 分不出场景（2026-12-09 审计：近 7 天 4490 行全是 "shutdown"，等于没有这个字段）。
	pi.on("session_shutdown", (event) => teardown(event?.reason ?? "shutdown"));

	// `/mailbox` 只给人看现场：名册里有哪些会话、自己投递过几条
	pi.registerCommand("mailbox", {
		description:
			"显示 pi-mailbox 名册/自己的收件箱状态（外部脚本用 bin/mailbox-send 投递）；名册只列 pid+cwd 齐且心跳未过期的会话（缺 heartbeatAt 按不过期放行；目录缺失按空名册）",
		handler: async (_args, ctx) => {
			try {
				const entries = listPresence(presenceDir());
				const lines = [
					`名册 ${entries.length} 个交互会话；本进程已投递 ${state.delivered} 条`,
					...entries.map(
						(e) => `  pid ${e.pid}  ${e.boot ? "[自动化]" : "[手开]"}  ${e.busy ? "忙" : "闲"}  ${e.cwd}`,
					),
				];
				ctx.ui.notify(lines.join("\n"), "info");
			} catch (error) {
				ctx.ui.notify(`mailbox 读取失败：${String(error)}`, "error");
			}
		},
	});
}
