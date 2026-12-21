/**
 * `last-handoff.json`：15 s 去抖与「同一会话已交接过」窗口（30 min）的**唯一**状态（磁盘 + 内存）。
 *
 * 为什么单独成文件：两条判据共用同一份记录，而换会话（`/new`、交接本身、`/reload`）会重新实例化扩展 ⇒
 * 只活在模块变量里的时钟等于不存在，刚换完会话马上又能交接（交接乒乓）。拆出来后这段状态机可以像
 * `pi-auto/src/policy/*` 一样离线测，不必整扩展跑。
 *
 * 状态是**每个实例一份**（`createLastHandoffStore`），不是模块级：同进程里的两个扩展实例不能共享时钟。
 *
 * 同一份文件还是**交棒确认的写侧**（第 7 轮决策 7 冻结的跨包协议）：`/handoff-new` 派发时写
 * `{fromPid, fromSessionId, cwd, at}`（原子写、覆盖式、只留最后一次），新会话的 `session_start` 读到
 * ⇒ `consume()` 交回证据（用于 `swapped` 审计）并删文件；`pi-auto` 侧读同名键、负责**别的进程**留下的
 * 记录（写 `renew-handoff-done`）。只活在内存里的「刚交接完」标记不行：换会话会重新实例化扩展。
 *
 * 失败口径沿用历史契约：读不到 / 写不进 = 「没有记录」，从不抛（写失败只是少一层跨会话去抖，不阻断交接）。
 */
import fs from "node:fs";

import { readJson, writeJsonAtomic } from "pi-plugin-kit";

import { asTargetConfig } from "./target-config.ts";
import type { HandoffTargetConfig } from "./target-config.ts";

/** 两条判据之间的 15 s：只拦「刚换完会话马上又来一次」。 */
export const DEBOUNCE_MS = 15_000;
/** 同一会话已经交接过 ⇒ 再派一次只会把这个会话自己换掉（交接乒乓）。 */
const SAME_SESSION_WINDOW_MS = 30 * 60_000;

/** `{at, fromSessionId}`：两半必须一起还原（见 `snapshot`）。 */
export type LastHandoffSnapshot = { at: number; fromSessionId?: string };

/** `consume()` 交回的消费证据：`swapped` 审计要写的那两个旧记录字段；`target` 是替换侧要应用的**目标配置**（若记录里有）。 */
export type ConsumedHandoff = { fromPid: number; fromSessionId: string; target?: HandoffTargetConfig };

/**
 * 盘上那条记录。键名是**跨包协议**（第 7 轮决策 7 冻结）：`{fromPid, fromSessionId, cwd, at}`，
 * `pi-auto` 侧按同名键读，改名必须两侧同步（`gate.sh` 的 w3 lane 对拍字面量）。
 */
type LastHandoffRecord = { at?: unknown; cwd?: unknown; fromPid?: unknown; fromSessionId?: unknown; target?: unknown };

export type LastHandoffStore = {
	/** 本 cwd 的落盘时刻（毫秒）；没有记录、别的项目的记录、坏记录都是 0。 */
	at(cwd: string): number;
	/** 去抖基线：内存值与磁盘值里的**最新者**（换过会话的实例也要认上一次交接）。 */
	clock(cwd: string): number;
	/** 换会话会重新实例化本扩展：把磁盘时刻并进本实例的内存基线（只升不降）。 */
	adopt(cwd: string): void;
	/** 同时落内存与磁盘；`at === 0` = 本 cwd 回滚到无记录（别的项目的记录留着）。`target` 可选：交接派发时把**目标配置**盖进同一条记录（替换侧 `session_start` 读出来应用），回滚/去抖章不带它。 */
	stamp(at: number, sessionId: string | undefined, cwd: string, target?: HandoffTargetConfig): void;
	/** 当前 cwd 的「上一次交接」快照（换会话失败时回滚用）。 */
	snapshot(cwd: string): LastHandoffSnapshot;
	/** 本会话已交接过且还在窗口内 ⇒ 那一刻（毫秒），否则 `undefined`。 */
	sameSessionAt(cwd: string, sessionId: string): number | undefined;
	/**
	 * `session_start` 的**消费口**（交棒确认写侧的读端）：同 cwd、本进程派的（`fromPid` 是自己）且
	 * `fromSessionId` 不是本会话 ⇒ 返回证据并删文件（协议：只留最后一次）。
	 * 别的进程留下的记录不属这里（那是 `pi-auto` 的 `renew-handoff-done` 通道）；`cwd` 不同 ⇒ 别人的记录，
	 * 留在盘上给那个项目去抖。
	 */
	consume(cwd: string, sessionId: string): ConsumedHandoff | undefined;
};

/** 窗口长度：默认 30 分钟，`PI_AGENT_HANDOFF_SAME_SESSION_MS` 可覆盖。 */
function sameSessionWindowMs(): number {
	const raw = Number(process.env.PI_AGENT_HANDOFF_SAME_SESSION_MS ?? "");
	return Number.isFinite(raw) && raw > 0 ? raw : SAME_SESSION_WINDOW_MS;
}

/**
 * 一个 `last-handoff.json` 路径对应一份状态。
 *
 * 记录形状 `{ at: ISO, fromPid, fromSessionId, cwd }`。`cwd` 是判据的一部分：一个 agentDir 会被多个项目
 * 共用，换到另一个项目后 15 s 内的**首次**交接不该被上一个项目的记录挡住。所以只采纳 `cwd` 与当前
 * `cwd` 相同的记录（没有 `cwd` 的旧记录仍算全局约束）；别的项目的记录留在文件里不删 —— 那个项目下次
 * 启动还要用它去抖自己。
 *
 * 落盘走 `writeJsonAtomic`（临时文件 + rename）：`fs.writeFileSync` 设一半被换会话打断会留下半截 JSON，
 * 下次读回是「没有记录」，去抖与同会话窗口双双失效 —— 而这正是它们唯一要拦的场景。
 */
export function createLastHandoffStore(file: string): LastHandoffStore {
	let clockBase = 0;

	const read = (): LastHandoffRecord | undefined => {
		const raw = readJson<LastHandoffRecord>(file);
		return raw && typeof raw === "object" ? raw : undefined;
	};

	const sameProject = (raw: LastHandoffRecord | undefined, cwd: string): boolean =>
		!(typeof raw?.cwd === "string" && raw.cwd !== "" && raw.cwd !== cwd);

	const readAt = (cwd: string): number => {
		const raw = read();
		if (!raw) return 0;
		if (!sameProject(raw, cwd)) return 0;
		const at = Date.parse(String(raw.at ?? ""));
		return Number.isFinite(at) ? at : 0;
	};

	return {
		at: readAt,
		clock(cwd) {
			return Math.max(clockBase, readAt(cwd));
		},
		adopt(cwd) {
			clockBase = Math.max(clockBase, readAt(cwd));
		},
		stamp(at, sessionId, cwd, target) {
			clockBase = at;
			if (!at) {
				if (sameProject(read(), cwd)) fs.rmSync(file, { force: true });
				return;
			}
			// 缺省 `fromSessionId`（只可能是回滚到一条盘上已不存在的记录）写 `null`：这条记录不参与同会话判据。
			writeJsonAtomic(file, { at: new Date(at).toISOString(), fromPid: process.pid, fromSessionId: sessionId ?? null, cwd, ...(target ? { target } : {}) });
		},
		snapshot(cwd) {
			const at = Math.max(clockBase, readAt(cwd));
			if (!at) return { at: 0 };
			const raw = read();
			// `fromSessionId` 只在盘上那条记录**就是**这个 `at` 的时候才取：否则 `at` 来自本实例内存
			//（本会话自己刚盖的章），没有 sessionId 可还原。
			const diskAt = Date.parse(String(raw?.at ?? ""));
			const fromSessionId =
				sameProject(raw, cwd) && diskAt === at && typeof raw?.fromSessionId === "string" ? raw.fromSessionId : undefined;
			return { at, fromSessionId };
		},
		sameSessionAt(cwd, sessionId) {
			if (!sessionId) return undefined;
			const raw = read();
			if (!raw) return undefined;
			if (!sameProject(raw, cwd)) return undefined;
			if (String(raw.fromSessionId ?? "") !== sessionId) return undefined;
			const at = Date.parse(String(raw.at ?? ""));
			if (!Number.isFinite(at) || Date.now() - at >= sameSessionWindowMs()) return undefined;
			return at;
		},
		consume(cwd, sessionId) {
			const raw = read();
			if (!raw || !sameProject(raw, cwd)) return undefined;
			const fromPid = typeof raw.fromPid === "number" ? raw.fromPid : undefined;
			const fromSessionId = typeof raw.fromSessionId === "string" && raw.fromSessionId !== "" ? raw.fromSessionId : undefined;
			// 两个消费口分工（协议冻结）：**别的进程**留下的记录归 pi-auto 的读侧（它写 `renew-handoff-done`），
			// 这里只管本进程里 pid 不变的换手 —— 只有 `fromSessionId`（被换掉的那个会话）认得出它。
			// 两边各写各的审计，不抢同一份记录（否则谁先跑谁删，另一个的确认永远是死的）。
			// `fromSessionId` 缺省（回滚写 `null` 的记录）⇒ 不消费：那次派发自己失败了，不是换手。
			if (fromPid !== process.pid || fromSessionId === undefined || fromSessionId === sessionId) return undefined;
			fs.rmSync(file, { force: true });
			// 目标配置跟着同一条记录走（`target` 是附加可选键，坏/缺 ⇒ 无目标，绝不抛）：替换侧据此应用 + 验证。
			const target = asTargetConfig(raw.target);
			return { fromPid, fromSessionId, ...(target ? { target } : {}) };
		},
	};
}
