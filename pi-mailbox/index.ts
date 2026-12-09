/**
 * pi-mailbox —— 让外部脚本（夜间收尾、watchdog、手工 nudge）能给**交互式** pi 会话递一句话，
 * 而不是只能在 tmux 里 send-keys 或弹一个 gnome 通知。
 *
 * 背景（2026-11-25）：外部收尾脚本 23:00 的收尾通知只对 tmux 托管会话
 * （`boot-*`）走 send-keys；用户自己在终端里开的 pi 会话它够不着，只能弹桌面通知提醒人。
 * 需求是「直接注入一条会话消息到那个 agent 窗口」。
 *
 * 机制（进程内插件 + 文件信箱，不依赖 tmux/tty/输入法）：
 *   1. 每个 TUI 会话写一份在线名册 `<mailboxRoot()>/presence/<pid>.json`
 *      （pid / sessionId / sessionFile / cwd / 是否自动化托管 / 心跳时间），每 15s 刷新，退出时删除。
 *   2. 外部脚本 `bin/mailbox-send`（Node）往 `<mailboxRoot()>/inbox/<pid>/` 落一个 JSON 文件。
 *   3. 本插件每 4s 扫自己的收件箱，读到就用 `pi.sendUserMessage(content, { deliverAs })` 注入 ——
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
 * 目录根与两类文件的字段表在本仓 `contract.md`（contractVersion: 1）：根只由 `mailboxRoot()` 解析，
 * 写方（mailbox-send / pi-wechat-gateway / pi-session-lock+session-follow）+ 外部脚本都指向它；
 * pi-auto 2.0 起不再是写方（自唤醒走 pi.sendUserMessage），本文件里 `from: "pi-auto"` 的分支只服务旧版。
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { buildUserContent } from "./src/attachments.ts";
import { CONTRACT_VERSION, selfCheckMailbox, writePresenceFile } from "./src/contract.mjs";
import { drainInbox, isStaleCtx } from "./src/delivery.ts";
import { dropStaleHandoffs, SESSION_REPLACEMENT_REASONS } from "./src/gc.ts";
import { logLine } from "./src/log.mjs";
import { ensureDirs, inboxRoot, logsDir, presenceDir } from "./src/paths.mjs";

// ── 兼容旧名：0.6.x 及以前这些都从 index.ts 导出（跨包用例 / 外部脚本按老名 import）。
export {
	CONTRACT_VERSION,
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
	collectPresenceGarbage,
	DEAD_PRESENCE_AGE_MS,
	dropStaleHandoffs,
	isHandoffFromBeforeReplacement,
	maybeCollectPresenceGarbage,
	PRESENCE_GC_INTERVAL_MS,
} from "./src/gc.ts";
export { isExpired, planDelivery, resolveDeliverAs } from "./src/delivery.ts";
export type { DeliverAs, DeliveryPlan, InboxAttachment, InboxItem, InboxMessage } from "./src/delivery.ts";
export type { SelfCheckResult } from "./src/contract.mjs";

const POLL_MS = 4000;
const HEARTBEAT_MS = 15000;

/** 当前交互会话的运行时状态；ticker 与事件共用这一份。 */
type MailboxState = {
	ctx?: ExtensionContext;
	startedAt: string;
	/**
	 * 本进程上一次「换会话实例」的时刻（`session_start` 且 `reason ∈ {new,fork}`，ISO）。
	 * 只有内容级守卫用：`kind:"handoff"` 件的 `ts` 早于它 ⇒ 那是上一会话的交接件。
	 */
	replacedAt?: string;
	presenceFile?: string;
	inboxDir?: string;
	timer?: NodeJS.Timeout;
	heartbeat?: NodeJS.Timeout;
	delivered: number;
};

const state: MailboxState = { startedAt: new Date().toISOString(), delivered: 0 };

/** 会话被替换/重载后旧 ctx 会失效：立刻摘掉 timer 与名册，别每 2.5s 写一条错误。 */
function teardown(reason: string): void {
	if (state.timer) {
		clearInterval(state.timer);
		state.timer = undefined;
	}
	if (state.heartbeat) {
		clearInterval(state.heartbeat);
		state.heartbeat = undefined;
	}
	if (state.presenceFile) {
		try {
			fs.rmSync(state.presenceFile, { force: true });
		} catch {
			/* ignore */
		}
		state.presenceFile = undefined;
	}
	state.inboxDir = undefined;
	state.ctx = undefined;
	logLine("teardown", { reason });
}

/** 写本进程的名册（原子写走 `contract.writePresenceFile`）；根每次现取，不再有 import 时固化的常量。 */
function writePresence(pi: ExtensionAPI): void {
	const ctx = state.ctx;
	if (!ctx || !state.presenceFile) return;
	try {
		ensureDirs();
		state.presenceFile = writePresenceFile(process.pid, {
			pid: process.pid,
			// 写方标自己的契约版本：读方拿它自检，对不上就报一次（契约.md 的「未知字段策略」）
			contractVersion: CONTRACT_VERSION,
			sessionId: ctx.sessionManager.getSessionId(),
			sessionFile: ctx.sessionManager.getSessionFile() ?? null,
			cwd: ctx.sessionManager.getCwd() || ctx.cwd,
			name: pi.getSessionName() ?? null,
			mode: ctx.mode,
			// 自动化托管会话的判据：`PI_HUB_BOOT=1`（hub 开机拉起子进程的标记）+ 三个历史读侧兼容名
			boot: Boolean(
				process.env.PI_BOOT_SESSION_ID ||
					process.env.PI_GUARD_DIR ||
					process.env.PI_RUN_DIR ||
					process.env.PI_HUB_BOOT === "1",
			),
			// `bootSession` 是「这个会话叫什么」：显式 id 优先；只有 hub 开关位时用固定名 `hub-boot`（不认识就给 null）
			bootSession: process.env.PI_BOOT_SESSION_ID ?? (process.env.PI_HUB_BOOT === "1" ? "hub-boot" : null),
			tmux: Boolean(process.env.TMUX),
			busy: !ctx.isIdle(),
			delivered: state.delivered,
			startedAt: state.startedAt,
			heartbeatAt: new Date().toISOString(),
		});
	} catch (error) {
		if (isStaleCtx(error)) {
			teardown("stale-ctx:writePresence");
			return;
		}
		logLine("error", { where: "writePresence", error: String(error) });
	}
}

/** 扫自己的收件箱并注入；`src/delivery.ts` 只认收到的回调，不认识 pi 的 API。 */
function drain(pi: ExtensionAPI): number {
	const inboxDir = state.inboxDir;
	if (!inboxDir) return 0;
	return drainInbox({
		inboxDir,
		replacedAt: state.replacedAt,
		// 无附件时 `buildUserContent()` 原样返回字符串（与改动前一字不差）；有图片才变成 pi 原生
		// content 数组（`[{type:"text"}, {type:"image",data,mimeType}]`），非图片只追加 `[附件] <path>`。
		// 返回值要交出去（不是丢弃语句）：宿主若改成返回 promise，`drainInbox()` 靠它判「投递未定论」。
		send: (text, attachments, deliverAs) => pi.sendUserMessage(buildUserContent(text, attachments), { deliverAs }),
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
			state.presenceFile = path.join(presenceDir(), `${process.pid}.json`);
			state.inboxDir = path.join(inboxRoot(), String(process.pid));
			fs.mkdirSync(state.inboxDir, { recursive: true });
			// 读方语义 7：换会话（/new、fork）时先扣下上一会话残留的 pi-auto 交接件 ——
			// 必须在下面的 drain() 之前，否则同一次 session_start 就把它投出去了。
			dropStaleHandoffs(state.inboxDir, event?.reason);
			writePresence(pi);

			state.timer ??= setInterval(() => {
				try {
					writePresence(pi);
					drain(pi);
				} catch (error) {
					logLine("error", { where: "tick", error: String(error) });
				}
			}, POLL_MS);
			state.timer.unref?.();

			state.heartbeat ??= setInterval(() => writePresence(pi), HEARTBEAT_MS);
			state.heartbeat.unref?.();

			drain(pi); // 启动前落在信箱里的消息也要投递
			logLine("presence", { pid: process.pid, cwd: ctx.cwd, mode: ctx.mode });
		} catch (error) {
			logLine("error", { where: "session_start", error: String(error) });
		}
	});

	// sessionId/sessionFile 变了（/resume、改名、切目录）就换 ctx 引用并刷新名册
	pi.on("session_info_changed", (_event, ctx) => {
		state.ctx = ctx;
		writePresence(pi);
	});

	// 透传宿主给的原因（`reload` / `quit` / `new` / `fork`…）：恒写 "shutdown" 会让 teardown.log
	// 分不出场景（2026-12-09 审计：近 7 天 4490 行全是 "shutdown"，等于没有这个字段）。
	pi.on("session_shutdown", (event) => teardown(event?.reason ?? "shutdown"));

	// `/mailbox` 只给人看现场：名册里有哪些会话、自己投递过几条
	pi.registerCommand("mailbox", {
		description: "显示 pi-mailbox 名册/自己的收件箱状态（外部脚本用 bin/mailbox-send 投递）",
		handler: async (_args, ctx) => {
			try {
				const dir = presenceDir();
				const entries = fs
					.readdirSync(dir)
					.filter((f) => f.endsWith(".json"))
					.map((f) => {
						try {
							return JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8"));
						} catch {
							return undefined;
						}
					})
					.filter(Boolean) as Array<Record<string, unknown>>;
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
