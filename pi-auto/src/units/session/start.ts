/**
 * `session_start` 之后的重新排程（`rearmAfterStart`）。
 *
 * 为什么需要单独一段：`armIdle` 只在 settle 里调，而 `reload_runtime` 是 `terminate: true`
 * （这一轮**到此结束**、不会再有 settle），`auto_switch on` 又只改 keepAlive 不改句柄 ⇒
 * 「on + /reload」在旧实现里等于「许可了但没人叫」（y700，2026-12-08：resumed 之后零事件）。
 * 换实例（`/reload`、`/new`、resume、交棒 fork）后由入口在等待件对齐之后调这里补一次排程。
 * `startup`（人刚开的会话）**故意不排**：新开的空会话里谁也没在等接续，闲置 5 分钟就被投一条
 * steer 消息是惊吓不是帮忙（fixture 也默认 keepAlive=true）——只留 `startup-rearm-skip` 审计。
 *
 * 口径与 settle 完全一致（别在这里另立一套）：
 *   - 开关关着 ⇒ 只留审计（`skip reason=off-after-start`）；
 *   - 还有等待件（计时器 / 后台命令）⇒ 它们到点会叫醒，不叠一次 idle（`timer-wait`）；
 *   - 否则排一次 idle 轻推（`idle-rearm-after-start`）。
 * 子代理进程不参与：入口已经在 `inChildProcess()` 早退。
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { agentDir, audit, formatLocal } from "../../kit/paths.ts";
import type { SessionRuntime } from "./runtime.ts";

/** `session_start` 只用到启动原因（`startup` / `reload` / `new` / `resume` / `fork`）。 */
export interface StartEvent {
	reason: string;
}

/** 只有「换了个实例、上一条线索还在」的启动才重排；`startup` 不在里面（见文件头）。 */
const REARM_REASONS: readonly string[] = ["reload", "new", "resume", "fork"];

/**
 * 交棒确认协议的落点（写侧在 pi-agent-handoff，两侧字段名冻结：`{fromPid,fromSessionId,cwd,at}`）。
 *
 * 不硬编码 `~/.pi`：`agentDir()` 认 `PI_CODING_AGENT_DIR`（测试/多实例各有一份 agent 目录）。
 */
function lastHandoffPath(): string {
	return path.join(agentDir(), "state", "agent-handoff", "last-handoff.json");
}

/** 写侧一次只留最后一次交棒的快照（原子写、覆盖式）。 */
interface LastHandoffSnapshot {
	fromPid?: number;
	fromSessionId?: string;
	cwd?: string;
	at?: string;
}

/**
 * 交棒确认（读侧，A3-P1-1）：pi-agent-handoff 派发 `/handoff-new` 成功后写下 `last-handoff.json`。
 * 新实例第一次 `session_start` 读到「`fromPid` 不是本进程」就说明上一次交棒真的换了手
 * （旧进程已经不在，轮询式的 `watchHandoff` 根本看不到）⇒ 记 `renew-handoff-done` 并删掉这份一次性快照。
 * `fromPid === process.pid`（同进程 `/new`）留给写侧自己的 `session_start` 消费；坏 JSON/读不到
 * 一律当「没有」，不抛（开机阶段任何异常都不该把会话带崩）。
 */
function consumeLastHandoff(cwd: string): void {
	const file = lastHandoffPath();
	let snap: LastHandoffSnapshot | null = null;
	try {
		snap = JSON.parse(fs.readFileSync(file, "utf8")) as LastHandoffSnapshot;
	} catch {
		return; // ENOENT / 坏 JSON / 无权限：都当「没发生过交棒」
	}
	if (!snap || typeof snap.fromPid !== "number") return;
	if (snap.fromPid === process.pid) return;
	audit({
		kind: "renew-handoff-done",
		from: "last-handoff",
		fromPid: snap.fromPid,
		fromSessionId: snap.fromSessionId ?? null,
		cwd: snap.cwd ?? cwd,
		at: snap.at ?? null,
	});
	try {
		fs.rmSync(file, { force: true });
	} catch {
		/* 删不掉就留着：下一次启动会再判一次（幂等） */
	}
}

export function rearmAfterStart(rt: SessionRuntime, event: StartEvent, ctx: ExtensionContext): void {
	// 先作废旧句柄：换实例后旧 idle 定时器指向的是上一份闭包，重复排会让会话被叫两次
	rt.clearIdle();
	// 换手确认读侧：与排程无关，任何 reason 都要消费（旧进程已死的交棒只有这里能看见）
	consumeLastHandoff(ctx.cwd);
	const now = rt.state;
	if (!now) return;
	if (!REARM_REASONS.includes(event.reason)) {
		audit({ kind: "skip", reason: "startup-rearm-skip", startReason: event.reason, cwd: now.cwd, rounds: now.rounds });
		return;
	}
	if (!now.keepAlive) {
		audit({ kind: "skip", reason: "off-after-start", cwd: now.cwd, rounds: now.rounds });
		return;
	}
	const waiting = rt.pending();
	if (waiting.timers || waiting.jobs) {
		audit({
			kind: "timer-wait",
			cwd: now.cwd,
			timers: waiting.timers,
			jobs: waiting.jobs,
			next: waiting.nextDue ? formatLocal(new Date(waiting.nextDue)) : null,
		});
		return;
	}
	rt.armIdle(rt.touch(ctx, { phase: "idle-wait" }));
	// `attempt: 0` 是「这次是启动后的重新武装，不是一次轻推」
	audit({ kind: "idle-rearm-after-start", reason: event.reason, attempt: 0, cwd: now.cwd });
}
