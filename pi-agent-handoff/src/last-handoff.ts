/**
 * `last-handoff.json`：15 s 去抖与「同一会话已交接过」窗口（30 min）的**唯一**状态（磁盘 + 内存）。
 *
 * 为什么单独成文件：两条判据共用同一份记录，而换会话（`/new`、交接本身、`/reload`）会重新实例化扩展 ⇒
 * 只活在模块变量里的时钟等于不存在，刚换完会话马上又能交接（交接乒乓）。拆出来后这段状态机可以像
 * `pi-auto/src/policy/*` 一样离线测，不必整扩展跑。
 *
 * 状态是**每个实例一份**（`createLastHandoffStore`），不是模块级：同进程里的两个扩展实例不能共享时钟。
 *
 * 失败口径沿用历史契约：读不到 / 写不进 = 「没有记录」，从不抛（写失败只是少一层跨会话去抖，不阻断交接）。
 */
import fs from "node:fs";

import { readJson, writeJsonAtomic } from "pi-plugin-kit";

/** 两条判据之间的 15 s：只拦「刚换完会话马上又来一次」。 */
export const DEBOUNCE_MS = 15_000;
/** 同一会话已经交接过 ⇒ 再派一次只会把这个会话自己换掉（交接乒乓）。 */
const SAME_SESSION_WINDOW_MS = 30 * 60_000;

/** `{at, sessionId}`：两半必须一起还原（见 `snapshot`）。 */
export type LastHandoffSnapshot = { at: number; sessionId?: string };

type LastHandoffRecord = { at?: unknown; cwd?: unknown; sessionId?: unknown };

export type LastHandoffStore = {
	/** 本 cwd 的落盘时刻（毫秒）；没有记录、别的项目的记录、坏记录都是 0。 */
	at(cwd: string): number;
	/** 去抖基线：内存值与磁盘值里的**最新者**（换过会话的实例也要认上一次交接）。 */
	clock(cwd: string): number;
	/** 换会话会重新实例化本扩展：把磁盘时刻并进本实例的内存基线（只升不降）。 */
	adopt(cwd: string): void;
	/** 同时落内存与磁盘；`at === 0` = 本 cwd 回滚到无记录（别的项目的记录留着）。 */
	stamp(at: number, sessionId: string | undefined, cwd: string): void;
	/** 当前 cwd 的「上一次交接」快照（换会话失败时回滚用）。 */
	snapshot(cwd: string): LastHandoffSnapshot;
	/** 本会话已交接过且还在窗口内 ⇒ 那一刻（毫秒），否则 `undefined`。 */
	sameSessionAt(cwd: string, sessionId: string): number | undefined;
};

/** 窗口长度：默认 30 分钟，`PI_AGENT_HANDOFF_SAME_SESSION_MS` 可覆盖。 */
function sameSessionWindowMs(): number {
	const raw = Number(process.env.PI_AGENT_HANDOFF_SAME_SESSION_MS ?? "");
	return Number.isFinite(raw) && raw > 0 ? raw : SAME_SESSION_WINDOW_MS;
}

/**
 * 一个 `last-handoff.json` 路径对应一份状态。
 *
 * 记录形状 `{ at: ISO, fromPid, sessionId, cwd }`。`cwd` 是判据的一部分：一个 agentDir 会被多个项目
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
		stamp(at, sessionId, cwd) {
			clockBase = at;
			if (!at) {
				if (sameProject(read(), cwd)) fs.rmSync(file, { force: true });
				return;
			}
			// 缺省 `sessionId`（只可能是回滚到一条盘上已不存在的记录）写 `null`：这条记录不参与同会话判据。
			writeJsonAtomic(file, { at: new Date(at).toISOString(), fromPid: process.pid, sessionId: sessionId ?? null, cwd });
		},
		snapshot(cwd) {
			const at = Math.max(clockBase, readAt(cwd));
			if (!at) return { at: 0 };
			const raw = read();
			// `sessionId` 只在盘上那条记录**就是**这个 `at` 的时候才取：否则 `at` 来自本实例内存
			//（本会话自己刚盖的章），没有 sessionId 可还原。
			const diskAt = Date.parse(String(raw?.at ?? ""));
			const sessionId = sameProject(raw, cwd) && diskAt === at && typeof raw?.sessionId === "string" ? raw.sessionId : undefined;
			return { at, sessionId };
		},
		sameSessionAt(cwd, sessionId) {
			if (!sessionId) return undefined;
			const raw = read();
			if (!raw) return undefined;
			if (!sameProject(raw, cwd)) return undefined;
			if (String(raw.sessionId ?? "") !== sessionId) return undefined;
			const at = Date.parse(String(raw.at ?? ""));
			if (!Number.isFinite(at) || Date.now() - at >= sameSessionWindowMs()) return undefined;
			return at;
		},
	};
}
