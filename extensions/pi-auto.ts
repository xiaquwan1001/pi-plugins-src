/**
 * pi-auto —— 无人值守会话的**会话内侧**（唯一自动化插件）。
 *
 * 只做一件事：会话还有活时，在 `agent_before_settle` 排一个 **idle watchdog**，到点（默认 5m、当天有界）
 * 经 **pi-mailbox 文件信箱**轻推一次（注入由 pi-mailbox 插件完成，本插件不自己发消息）。**不做 loop**：
 * settle 不 `continue`（不再「消息刚结束就唤醒」）。上游/工具错误结束这一轮时走 mailbox 轻推（默认最多 3 次）；
 * `aborted`（人按 Esc / 宿主主动 abort）**不推**（`PI_AUTO_NUDGE_ON_ABORT=1` 才恢复旧行为）。
 *
 * 边界：
 *   - 不 import 服务端 bash/CLI；只读写 `state/auto/` 下的文件。
 *   - 不实现夜间收尾、不决定收工：收工信号只有 agent 自己 `auto_switch off`（或 `pi-auto done` 写 retired）；
 *     夜间收盘只是 daemon 发的一条提醒（`pi_night_remind`），不落盘、不关会话。
 *   - 不实现上下文阈值读取（用宿主 `ctx.getContextUsage()`）、不实现投递通道（pi-mailbox）。
 *   - 子代理/async runner 进程直接不参与。
 *
 * 状态（`<agentDir>/state/auto/`，`PI_AUTO_STATE_DIR` 可覆盖）：
 *   session-<pid>.json  { pid,cwd,slug,sessionId,boot,keepAlive,rounds,outcome,phase,updatedAt,... }
 *   retired/<slug>.json { date,reason,scope,sessionId,pid,boot,promptHash }
 *                       本会话已收工 + 哪个工单收的（指纹变了 ⇒ 服务可重新拉起）
 *   audit.log           一行一条 JSON
 */
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type AutoState = {
	pid: number;
	cwd: string;
	slug: string;
	sessionId: string;
	boot: boolean;
	keepAlive: boolean;
	rounds: number;
	outcome: string;
	phase: string;
	lastNudgeAt: string | null;
	startedAt: string;
	updatedAt: string;
	/** 交接线状态：0 未到线 / 1 已提醒 / 2 提醒过仍未交接（升级口径）。 */
	handoffStage?: number;
	handoffPercent?: number | null;
	handoffReminders?: number;
	/** 观测到的最高上下文百分比（审计用，便于事后核「为什么这时交接」）。 */
	contextPercentMax?: number | null;
	/** 上次真正发交接指令的时刻（ISO）：防「交接出来的新会话基线就超线」时的乒乓。 */
	lastHandoffAt?: string | null;
	/** idle 轻推：当天已推次数 / 计数所属日期 / 下一次到点时刻（ISO，null=没排）。 */
	idleNudges?: number;
	idleDate?: string;
	idleDueAt?: string | null;
	/** 「批次完成 → 交棒」：当天次数 / 日期 / 各批次完成摘要（跨会话累计，写进下一份 brief 的「不要重做」）/ 上次交接时刻。 */
	renewCount?: number;
	renewDate?: string;
	renewDone?: string[];
	lastRenewAt?: string | null;
};

const STATUS_KEY = "pi-auto";
/** 托管会话的判据（新名 + 兼容旧名）。 */
const BOOT_ENV = ["PI_AUTO_SESSION_ID", "PI_BOOT_SESSION_ID", "PI_RUN_DIR", "PI_GUARD_DIR"] as const;
/** 上游/工具错误结束后的 mailbox 轻推间隔（ms）：15s → 30s → 1m → 2m → 5m，之后固定 5m。 */
const NUDGE_DELAYS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
/** 错误轻推的默认次数上限（用尽即闭嘴，直到下一轮 completed 才重新起算）。`PI_AUTO_NUDGE_MAX` 可改，0 = 关掉。 */
const NUDGE_MAX_DEFAULT = 3;

/** aborted 是否也轻推：默认**不推**（aborted 恒由某方主动 abort 触发，最常见就是人按 Esc）。 */
export function nudgeOnAbort(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.PI_AUTO_NUDGE_ON_ABORT?.trim().toLowerCase();
	return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

export function nudgeMax(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.PI_AUTO_NUDGE_MAX?.trim();
	if (raw === undefined || raw === "") return NUDGE_MAX_DEFAULT;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : NUDGE_MAX_DEFAULT;
}

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

export function autoRoot(): string {
	return process.env.PI_AUTO_STATE_DIR?.trim() || path.join(agentDir(), "state", "auto");
}

export function retiredRoot(): string {
	return path.join(autoRoot(), "retired");
}

/**
 * 工作目录 → retired 文件名。必须与 lib.sh:pi_slug_for 同构：
 * 相对 $HOME 的路径，非 [A-Za-z0-9_-] 全部折成 '-'，连续 '-' 合并，去首尾。
 */
export function slugFor(cwd: string): string {
	const home = path.resolve(os.homedir());
	const abs = path.resolve(cwd);
	if (abs === home) return "home";
	const rel = abs.startsWith(`${home}${path.sep}`) ? abs.slice(home.length + 1) : abs.replace(/^\/+/, "");
	const clean = rel.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
	return clean || "root";
}

/** 子代理进程（含 pi-subagents async runner）：续轮不关它的事，直接不参与。 */
export function inChildProcess(env: NodeJS.ProcessEnv = process.env): boolean {
	const depth = (v: string | undefined) => Number(v ?? "") >= 1;
	return (
		env.PI_SUBAGENT_CHILD === "1" ||
		depth(env.PI_SUBAGENT_DEPTH) ||
		depth(env.PI_FABRIC_DEPTH) ||
		Boolean(env.PI_FABRIC_AGENT_NAME) ||
		Boolean(env.PI_SUBAGENT_PARENT_SESSION) ||
		env.PI_ASYNC_NATIVE_RUNNER === "1"
	);
}

export function isBootSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return BOOT_ENV.some((k) => Boolean(env[k]?.trim()));
}

export function statePath(pid: number): string {
	return path.join(autoRoot(), `session-${pid}.json`);
}

export function readState(pid: number): AutoState | null {
	try {
		return JSON.parse(fs.readFileSync(statePath(pid), "utf8")) as AutoState;
	} catch {
		return null;
	}
}

export function retiredFile(cwd: string): string {
	return path.join(retiredRoot(), `${slugFor(cwd)}.json`);
}

/**
 * 「这份工单」的指纹 = sha1(projects[].prompt + "\n" + 作用域命中的 today.prompt)。
 * 与 lib.sh:pi_job_fingerprint 同口径。收工标记记的是**哪个工单收的工**，
 * 不是「这个目录今天不许再动」——需求变了就该重新拉起（2026-12-05 用户口径）。
 */
export function jobFingerprint(cwd: string, now = new Date()): string {
	const dir = resolveDir(cwd);
	let prompt = "";
	let today = "";
	try {
		const plan = readPlan();
		const proj = plan.projects.find((p) => p.dir && resolveDir(p.dir) === dir);
		prompt = proj?.prompt ?? "";
		if (plan.today.date === localDate(now) && (!plan.today.dir || resolveDir(plan.today.dir) === dir)) {
			today = plan.today.prompt ?? "";
		}
	} catch {
		/* plan 读不到就按空指纹算（等价于 legacy 行为） */
	}
	return crypto.createHash("sha1").update(`${prompt}\n${today}`).digest("hex");
}

/**
 * 今天是否已为**这份工单**收工。legacy（没有 promptHash 的旧文件）按「已收工」处理，
 * 避免升级后把旧的收工标记当成新活。
 */
export function retiredToday(cwd: string, now = new Date()): boolean {
	try {
		const data = JSON.parse(fs.readFileSync(retiredFile(cwd), "utf8")) as { date?: string; promptHash?: string };
		if (data.date !== localDate(now)) return false;
		if (!data.promptHash) return true;
		return data.promptHash === jobFingerprint(cwd, now);
	} catch {
		return false;
	}
}

function localDate(d: Date): string {
	const off = d.getTimezoneOffset() * 60_000;
	return new Date(d.getTime() - off).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- 首装默认值 + 守护进程首提醒
//
// 首次安装（`state/auto/config.json` 不存在）时写一份配置：auto **默认开**（之后每个会话都按
// `defaultOn` 起；`PI_AUTO_DEFAULT_ON=0|off|false|no` 可关）。同时体检配套守护进程
// `pi-auto.service`：没安装 / 没启用 / 没在跑就在**第一次**会话里提醒一次（`daemonRemindedAt`
// 落盘后不再提醒），底栏用 `svc!` 常驻标出「守护进程不在」。

export type AutoConfig = {
	version: 1;
	/** 首次运行（= 安装）时刻。 */
	installedAt: string;
	/** 新会话的默认开关（首装为 true）。 */
	defaultOn: boolean;
	/** 守护进程缺位提醒发过的时刻；非空 = 已经提醒过，不再提醒。 */
	daemonRemindedAt: string | null;
	/** 最近一次体检结果（底栏 `svc!` 用），null = 还没查过。 */
	daemonOk: boolean | null;
};

export function configPath(): string {
	return path.join(autoRoot(), "config.json");
}

export function readConfig(): AutoConfig | null {
	try {
		const raw = JSON.parse(fs.readFileSync(configPath(), "utf8")) as Partial<AutoConfig> | null;
		if (!raw || typeof raw !== "object") return null;
		return {
			version: 1,
			installedAt: typeof raw.installedAt === "string" ? raw.installedAt : new Date().toISOString(),
			// 老配置（没这个键）按「开」处理：首装默认开是本插件的口径
			defaultOn: typeof raw.defaultOn === "boolean" ? raw.defaultOn : true,
			daemonRemindedAt: typeof raw.daemonRemindedAt === "string" ? raw.daemonRemindedAt : null,
			daemonOk: typeof raw.daemonOk === "boolean" ? raw.daemonOk : null,
		};
	} catch {
		return null;
	}
}

export function writeConfig(cfg: AutoConfig): void {
	try {
		fs.mkdirSync(autoRoot(), { recursive: true });
		const file = configPath();
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`);
		fs.renameSync(tmp, file);
	} catch {
		/* 配置写不进去 = 按缺省口径走，不阻断会话 */
	}
}

/** 首装时的默认开关：默认开，`PI_AUTO_DEFAULT_ON=0|off|false|no` 可关。 */
export function envDefaultOnOverride(env: NodeJS.ProcessEnv = process.env): boolean | null {
	const raw = (env.PI_AUTO_DEFAULT_ON ?? "").trim().toLowerCase();
	if (!raw) return null;
	return !(raw === "0" || raw === "off" || raw === "false" || raw === "no");
}

export function envDefaultOn(env: NodeJS.ProcessEnv = process.env): boolean {
	return envDefaultOnOverride(env) ?? true;
}

/** 本会话的初始开关：托管会话恒开；否则 env 覆盖 > 首装配置 > 缺省开。 */
export function initialKeepAlive(cfg: AutoConfig | null, boot = isBootSession(), env: NodeJS.ProcessEnv = process.env): boolean {
	if (boot) return true;
	const override = envDefaultOnOverride(env);
	if (override !== null) return override;
	return cfg ? cfg.defaultOn : true;
}

export const DAEMON_UNIT = "pi-auto.service";

export type DaemonState = { installed: boolean; enabled: boolean; active: boolean; ok: boolean };

type UnitProbe = { ok: boolean; out: string };

function systemctlUser(...args: string[]): UnitProbe {
	try {
		const out = execFileSync("systemctl", ["--user", ...args], {
			encoding: "utf8",
			timeout: 3_000,
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { ok: true, out: out.trim() };
	} catch (error) {
		const e = error as { stdout?: string; stderr?: string };
		return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}`.trim() };
	}
}

/** `systemctl --user` 三态判定（可注入 runner，便于离线自测）。 */
export function probeDaemon(run: (args: string[]) => UnitProbe = (args) => systemctlUser(...args), unit = DAEMON_UNIT): DaemonState {
	const enabled = run(["is-enabled", unit]);
	const active = run(["is-active", unit]);
	const blob = `${enabled.out}\n${active.out}`;
	const installed = !/no such file|not-found|failed to get unit file state/i.test(blob);
	const enabledOk = enabled.ok && /^(enabled|static|indirect|alias|generated)\b/m.test(enabled.out);
	const activeOk = active.ok && /^active\b/m.test(active.out);
	return { installed, enabled: enabledOk, active: activeOk, ok: installed && enabledOk && activeOk };
}

/**
 * 首访提醒正文：只在「守护进程不完整 + 还没提醒过」时返回非空串。
 * 空串 = 不提醒（已经提醒过，或守护进程齐全）。
 */
export function firstRunNotice(cfg: AutoConfig, daemon: DaemonState): string {
	if (cfg.daemonRemindedAt) return "";
	if (daemon.ok) return "";
	const problems: string[] = [];
	if (!daemon.installed) problems.push("未安装");
	else if (!daemon.enabled) problems.push("未启用（开机不自启）");
	if (!daemon.active) problems.push("没在运行");
	return (
		`【pi-auto 首次提醒】auto 已默认开启（本会话 keepAlive=on，idle 到点会经 pi-mailbox 轻推一次）。\n` +
		`配套守护进程 ${DAEMON_UNIT} ${problems.join("、")}：按 plan.json 自动拉起/保活项目会话还不会工作。\n` +
		"启用：`pi-auto service install`，再用 `pi-auto plan edit` 把项目目录加进 plan.json。\n" +
		"（这条提醒只说一次；状态见底栏 `auto … svc!` 或 `pi-auto service status`。）"
	);
}

/** 收工 = 本会话停；顺带记下「哪份工单、哪个会话」收的，服务据此决定还要不要为同样的需求再拉起。 */
export function retire(cwd: string, reason: string, extra: { sessionId?: string; pid?: number; boot?: boolean } = {}): void {
	try {
		fs.mkdirSync(retiredRoot(), { recursive: true });
		const file = retiredFile(cwd);
		const payload = {
			date: localDate(new Date()),
			reason,
			scope: "session",
			sessionId: extra.sessionId ?? "",
			pid: extra.pid ?? process.pid,
			boot: extra.boot ?? false,
			promptHash: jobFingerprint(cwd),
		};
		fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
	} catch {
		/* 收工标记写不进去不影响会话退出 */
	}
}

export function unretire(cwd: string): void {
	try {
		fs.rmSync(retiredFile(cwd), { force: true });
	} catch {
		/* ignore */
	}
}

/** 续轮草稿：只提醒「还开着自己 decide」，不判定收工。 */
export function continuationText(round: number): string {
	return (
		`【pi-auto 续轮 #${round}】开关仍开：继续推进手头这单（不问、不等确认）。` +
		"要做完了、或只剩人工/审批/环境门，就调 `auto_switch({action:\"off\"})` 收工；要交接就 `session_handoff`。"
	);
}

function audit(fields: Record<string, unknown>): void {
	try {
		fs.mkdirSync(autoRoot(), { recursive: true });
		fs.appendFileSync(path.join(autoRoot(), "audit.log"), `${JSON.stringify({ ts: new Date().toISOString(), ...fields })}\n`);
	} catch {
		/* 审计失败不影响会话 */
	}
}

function writeState(state: AutoState): void {
	try {
		fs.mkdirSync(autoRoot(), { recursive: true });
		const file = statePath(state.pid);
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
		fs.renameSync(tmp, file);
	} catch {
		/* 写不进去就少一次 nudge，不阻断会话 */
	}
}

export type MailboxEnqueueOpts = {
	/** 这条消息属哪个工作目录（pi-mailbox 按它做合并，auto_switch off 按它清场）。 */
	cwd?: string;
	/** 消息类别：timer / nudge / idle / handoff。 */
	kind?: string;
	/** 同一 key 的未投递件被就地替换，不叠两份：一次工作只叫一次。 */
	dedupeKey?: string;
	/** 有效期；过时由 pi-mailbox 扣下并记 expired.log。默认 1 小时。 */
	ttlMs?: number;
};

/** 通过 pi-mailbox 的文件协议递一条；真正注入由 mailbox 插件负责。 */
function enqueueMailbox(text: string, opts: MailboxEnqueueOpts = {}): void {
	try {
		const mailboxRoot = process.env.PI_AUTO_MAILBOX_DIR?.trim() || path.join(os.homedir(), ".pi", "agent", "mailbox");
		const inbox = path.join(mailboxRoot, "inbox", String(process.pid));
		fs.mkdirSync(inbox, { recursive: true });
		// 「同一条工作被叫两次」的机械成因之一：同一 dedupeKey 的旧件还在信箱里没人投，
		// 又来一条新的。先按 key 把未投递件撤掉（.delivering / .expired 不动）再写新的。
		let replaced = 0;
		if (opts.dedupeKey) {
			try {
				for (const f of fs.readdirSync(inbox)) {
					if (!f.endsWith(".json")) continue;
					try {
						const old = JSON.parse(fs.readFileSync(path.join(inbox, f), "utf8")) as { dedupeKey?: string; from?: string };
						if (old.from === "pi-auto" && old.dedupeKey === opts.dedupeKey) {
							fs.rmSync(path.join(inbox, f), { force: true });
							replaced += 1;
						}
					} catch {
						/* 坏件不管 */
					}
				}
			} catch {
				/* 目录不存在等 */
			}
		}
		const name = `${Date.now()}-pi-auto-${crypto.randomBytes(3).toString("hex")}.json`;
		const tmp = path.join(inbox, `.${name}.tmp`);
		const ttl = Number.isFinite(opts.ttlMs) ? Number(opts.ttlMs) : 3_600_000;
		const payload = {
			text,
			from: "pi-auto",
			kind: opts.kind ?? null,
			cwd: opts.cwd ?? null,
			dedupeKey: opts.dedupeKey ?? null,
			ts: new Date().toISOString(),
			// 会话被杀后残留件不应在 pid 复用时被当成新指令注入
			expiresAt: new Date(Date.now() + Math.max(0, ttl)).toISOString(),
		};
		fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`);
		fs.renameSync(tmp, path.join(inbox, name));
		if (replaced) audit({ kind: "nudge-deduped", key: opts.dedupeKey, replaced });
	} catch (error) {
		audit({ kind: "nudge-enqueue-failed", error: String(error) });
	}
}

/** 计时器消息的有效期：到点后这么久还没被投递（会话忙/已 off）就当成过期指令扣下。 */
export const TIMER_STALE_MS = 20 * 60_000;

/** `auto_switch off` 时清场：撤掉本会话所有待响计时器 + 扣掉尚未投递的 pi-auto 件。 */
export function purgeAutoMailbox(inboxDir: string, cwd?: string): { files: number } {
	let files = 0;
	try {
		for (const f of fs.readdirSync(inboxDir)) {
			if (!f.endsWith(".json")) continue;
			const full = path.join(inboxDir, f);
			try {
				const msg = JSON.parse(fs.readFileSync(full, "utf8")) as { from?: string; cwd?: string | null };
				if (msg.from !== "pi-auto") continue;
				if (cwd && msg.cwd && msg.cwd !== cwd) continue;
				fs.rmSync(full, { force: true });
				files += 1;
			} catch {
				/* 坏件交给 mailbox */
			}
		}
	} catch {
		/* 没有收件箱 */
	}
	return { files };
}

// ---------------------------------------------------------------- 预约（plan.json）
//
// 与服务侧 lib.sh 共用同一份 plan.json 契约：
//
// {
//   "version": 2,
//   "today":    { date, dir, prompt, hash, deliveredTo },   // 一次性：当天补充；dir 为空 = 广播
//                                                     // 非空 = 只投给该目录（单项目简报必填），见 lib.sh 顶部注释
//   "projects": [ { dir, enabled, prompt, until, oneoff, schedRevive } ],
//                            ^^^^^^^^^^^^^ 长期 prompt：不改就不变
//   "schedules":[ { id, dir, mode, at, atEpoch, time, prompt, enabled,
//                   createdAt, firedAt, lastFiredDay, createdBy } ]
// }
//
// mode=once      到点触发一次，触发后条目（连同 prompt）从 plan.json 删除 = 消费即清理；
// mode=recurring 每天 time 触发一次，prompt 长期保留，不改就不变。
//
// 本扩展只读写文件（不调 bash/CLI），写 plan.json 与 lib.sh 用同一把 <plan>.lockdir。
export type ScheduleMode = "once" | "recurring";

export type Schedule = {
	id: string;
	dir: string;
	mode: ScheduleMode;
	prompt: string;
	at: string;
	atEpoch: number;
	time: string | null;
	enabled: boolean;
	createdAt: string;
	firedAt: string | null;
	lastFiredDay: string | null;
	createdBy?: string;
};

export type PlanProject = {
	dir: string;
	enabled?: boolean;
	prompt?: string;
	until?: string;
	oneoff?: boolean;
	schedRevive?: boolean;
};

export type PlanFile = {
	version: number;
	today: { date: string; dir?: string; prompt: string; hash: string; deliveredTo: string[] };
	projects: PlanProject[];
	schedules: Schedule[];
};

/** 与服务侧保持一致：PI_AUTO_PLAN_FILE > PI_AUTO_AGENT_STATE/plan.json > state/auto/plan.json。 */
export function planFile(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.PI_AUTO_PLAN_FILE?.trim();
	if (explicit) return explicit;
	const agentState = env.PI_AUTO_AGENT_STATE?.trim();
	if (agentState) return path.join(agentState, "plan.json");
	return path.join(autoRoot(), "plan.json");
}

function emptyPlan(): PlanFile {
	return { version: 2, today: { date: "", dir: "", prompt: "", hash: "", deliveredTo: [] }, projects: [], schedules: [] };
}

export function readPlan(env: NodeJS.ProcessEnv = process.env): PlanFile {
	try {
		const raw = JSON.parse(fs.readFileSync(planFile(env), "utf8")) as Partial<PlanFile>;
		return {
			version: 2,
			today: { date: "", dir: "", prompt: "", hash: "", deliveredTo: [], ...(raw.today ?? {}) },
			projects: Array.isArray(raw.projects) ? raw.projects : [],
			schedules: Array.isArray(raw.schedules) ? raw.schedules : [],
		};
	} catch {
		return emptyPlan();
	}
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 读－改－写 plan.json：mkdir 锁 + pid 判活（与 lib.sh 同构）+ 临时文件 rename。 */
export function updatePlan(mutate: (plan: PlanFile) => void, env: NodeJS.ProcessEnv = process.env): PlanFile {
	const file = planFile(env);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const lockDir = `${file}.lockdir`;
	const deadline = Date.now() + 5_000;
	for (;;) {
		try {
			fs.mkdirSync(lockDir);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			let stale = false;
			try {
				const pid = Number(fs.readFileSync(path.join(lockDir, "pid"), "utf8").trim());
				if (pid > 0) {
					try {
						process.kill(pid, 0);
					} catch {
						stale = true;
					}
				}
			} catch {
				/* pid 还没写进去 */
			}
			if (!stale) {
				try {
					stale = Date.now() - fs.statSync(lockDir).mtimeMs > 30_000;
				} catch {
					/* ignore */
				}
			}
			if (!stale && Date.now() > deadline) stale = true;
			if (stale) {
				fs.rmSync(lockDir, { recursive: true, force: true });
				continue;
			}
			sleepSync(20);
		}
	}
	try {
		fs.writeFileSync(path.join(lockDir, "pid"), String(process.pid));
		const plan = readPlan(env);
		mutate(plan);
		plan.version = 2;
		const tmp = `${file}.tmp-${process.pid}`;
		fs.writeFileSync(tmp, `${JSON.stringify(plan, null, 2)}\n`);
		fs.renameSync(tmp, file);
		return plan;
	} finally {
		fs.rmSync(lockDir, { recursive: true, force: true });
	}
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

/** 本地时区 ISO（带 offset），给 plan.json 的 at 字段用。 */
export function localIso(d: Date): string {
	const offset = -d.getTimezoneOffset();
	const sign = offset >= 0 ? "+" : "-";
	const abs = Math.abs(offset);
	return (
		`${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T` +
		`${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}` +
		`${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
	);
}

export function formatLocal(d: Date): string {
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

const CJK_DIGIT: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function cjkNumber(text: string): number | null {
	if (/^\d+$/.test(text)) return Number(text);
	if (text in CJK_DIGIT) return CJK_DIGIT[text];
	const m = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(text);
	if (m) return (m[1] ? CJK_DIGIT[m[1]] : 1) * 10 + (m[2] ? CJK_DIGIT[m[2]] : 0);
	return null;
}

export type WhenResult = { mode: ScheduleMode; at: Date; time?: string; label: string };

/**
 * 认「什么时候」——给 agent 用的宽松解析（中文可读）：
 *   once:      “明天 07:40” / “明早七点” / “2026-12-06 07:40” / “07:40”（今天已过 ⇒ 明天）/ “+90m”
 *   recurring: “每天 07:40” / “daily 07:40” / “每早七点半”
 */
export function parseWhen(raw: string, now = new Date(), forced?: ScheduleMode): WhenResult {
	const input = String(raw ?? "").trim();
	if (!input) throw new Error("when 不能为空（例：明天 07:40 / 每天 07:40 / +90m）");
	let s = input
		.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
		.replace(/\u3000/g, " ")
		.toLowerCase();

	const recurringWord = /(每[天日早晚上]+|天天|daily|every\s*day|each\s*day)/;
	const detected: ScheduleMode | undefined = recurringWord.test(s) ? "recurring" : undefined;
	const mode: ScheduleMode = forced ?? detected ?? "once";
	s = s.replace(/每[天日早晚上]+|天天|daily|every\s*day|each\s*day/g, " ");

	let dayOffset = 0;
	let dayMarker = false;
	if (/(明天|明早|明晚|tomorrow)/.test(s)) {
		dayOffset = 1;
		dayMarker = true;
		s = s.replace(/(明天|明早|明晚|tomorrow)/g, " ");
	} else if (/(后天|day\s*after\s*tomorrow)/.test(s)) {
		dayOffset = 2;
		dayMarker = true;
		s = s.replace(/(后天|day\s*after\s*tomorrow)/g, " ");
	} else if (/(今天|今晚|today|tonight)/.test(s)) {
		dayMarker = true;
		s = s.replace(/(今天|今晚|today|tonight)/g, " ");
	}

	// 相对时间（整串就一个 +90m / in 2h / 3天）
	const rel = /^\s*(?:\+|in\s+|after\s+)?(\d+)\s*(分钟|小时|天|min|mins|minute|minutes|m|h|hr|hrs|hour|hours|d|day|days)\s*$/.exec(s);
	if (rel) {
		const n = Number(rel[1]);
		const unit = rel[2];
		const ms = /分钟|^min|^m$/.test(unit) ? 60_000 : /小时|^h|^hr|^hour/.test(unit) ? 3_600_000 : 86_400_000;
		const at = new Date(now.getTime() + n * ms);
		at.setSeconds(0, 0);
		return {
			mode,
			at,
			time: mode === "recurring" ? `${pad2(at.getHours())}:${pad2(at.getMinutes())}` : undefined,
			label: formatLocal(at),
		};
	}

	let year: number | undefined;
	let month: number | undefined;
	let day: number | undefined;
	const full = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/.exec(s);
	if (full) {
		year = Number(full[1]);
		month = Number(full[2]);
		day = Number(full[3]);
		s = s.replace(full[0], " ");
	} else {
		const md = /(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/.exec(s);
		if (md) {
			year = now.getFullYear();
			month = Number(md[1]);
			day = Number(md[2]);
			s = s.replace(md[0], " ");
		}
	}

	let hour: number | undefined;
	let minute = 0;
	const tm = /(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*(?::|点|时)\s*(\d{1,2}|[一二两三四五六七八九十]{1,3})?\s*分?/.exec(s);
	if (tm) {
		const h = cjkNumber(tm[1]);
		const mi = tm[2] ? cjkNumber(tm[2]) : 0;
		if (h === null || mi === null || h > 23 || mi > 59) throw new Error(`认不出时刻：${raw}`);
		hour = h;
		minute = mi;
	}

	if (mode === "recurring") {
		if (hour === undefined) throw new Error(`长期预约需要具体时刻，例：每天 07:40（收到：${raw}）`);
		const at = new Date(now);
		at.setSeconds(0, 0);
		if (year && month && day) at.setFullYear(year, month - 1, day);
		at.setHours(hour, minute, 0);
		if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
		return { mode, at, time: `${pad2(hour)}:${pad2(minute)}`, label: `每天 ${pad2(hour)}:${pad2(minute)}` };
	}

	if (hour === undefined && !(year && month && day)) {
		throw new Error(`预约需要具体时刻，例：明天 07:40（收到：${raw}）`);
	}
	const at = new Date(now);
	at.setSeconds(0, 0);
	if (year && month && day) at.setFullYear(year, month - 1, day);
	else at.setDate(at.getDate() + dayOffset);
	at.setHours(hour ?? 9, minute, 0);
	if (!dayMarker && at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
	return { mode, at, label: formatLocal(at) };
}

function newScheduleId(now = new Date()): string {
	return `sch-${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${crypto.randomBytes(3).toString("hex")}`;
}

function resolveDir(input: string): string {
	const home = process.env.HOME?.trim() || os.homedir();
	const raw = input.trim();
	const expanded = raw === "~" ? home : raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
	return path.resolve(expanded);
}

function describeSchedule(s: Schedule): string {
	const when = s.mode === "recurring" ? `每天 ${s.time ?? "?"}` : s.at;
	const state = s.enabled ? "on" : "off";
	const prompt = s.prompt.replace(/\s+/g, " ").slice(0, 120);
	return `  ${s.id}  [${s.mode}/${state}]  ${when}  ${s.dir}\n      任务：${prompt}`;
}

export { describeSchedule };

// ---------------------------------------------------------------- 今日补充（today）
//
// 2026-12-05 事故：today.prompt 原来没有作用域，单个项目的简报被投进所有会话。
// 现在的约束（与 lib.sh 同一份契约）：
//   - 作用域默认 = 会话 cwd（天然隔离），只有显式 all:true 才是广播；
//   - 跨项目写（scope ≠ cwd）或广播，**首次调用只拦截并警告**，按同样参数第二次调用才生效；
//   - 覆盖别人已占用的 today 也算跨项目写，同样两次确认；
//   - hash 必须与 lib.sh 的 pi_plan_today_hash 一致：sha1(prompt + "\n" + dir)。
export function todayHash(prompt: string, dir: string): string {
	return crypto.createHash("sha1").update(`${prompt}\n${dir}`).digest("hex");
}

export type TodayWriteCheck = { needsConfirm: boolean; reason?: string };

/** 纯函数：这次写 today 要不要二次确认（便于离线自测）。 */
export function checkTodayWrite(plan: PlanFile, scope: string, cwd: string, text: string, today = localDate(new Date())): TodayWriteCheck {
	const sameAsNow = plan.today.date === today && plan.today.prompt === text && (plan.today.dir ?? "") === scope;
	if (sameAsNow) return { needsConfirm: false };
	const crossProject = scope === "" || resolveDir(scope) !== resolveDir(cwd);
	const occupiesOthers = plan.today.date === today && (plan.today.prompt ?? "").trim() !== "" && (plan.today.dir ?? "") !== scope;
	if (crossProject && occupiesOthers) {
		const owner = plan.today.dir ? plan.today.dir : "所有 enabled 项目（广播）";
		return {
			needsConfirm: true,
			reason:
				scope === ""
					? `广播给所有 enabled 项目，且会覆盖 ${owner} 今天的补充`
					: `跨项目写（${resolveDir(scope)}），且会覆盖 ${owner} 今天的补充`,
		};
	}
	if (crossProject) {
		return {
			needsConfirm: true,
			reason:
				scope === ""
					? "广播给所有 enabled 项目（不是只给本会话）"
					: `写的是别的项目（${resolveDir(scope)}），本会话 cwd=${resolveDir(cwd)}`,
		};
	}
	if (occupiesOthers) {
		const owner = plan.today.dir ? plan.today.dir : "所有 enabled 项目（广播）";
		return { needsConfirm: true, reason: `会覆盖 ${owner} 今天的补充` };
	}
	return { needsConfirm: false };
}

// ---------------------------------------------------------------- 计时器（会话内自主预约）
//
// 2026-12-05 事故：limbus 那轮 113 min 里有 110 min 是 `bash sleep 1500`（轮内阻塞等待），
// 一次 abort 就让整轮白等。改成「预约一个到点唤醒」：调完直接结束本轮，到点由 pi-mailbox
// 递一条消息把会话叫起来 —— 等待期间不烧 token、不占工具位、可 list/cancel。
//
// 落盘 `state/auto/timers/<pid>.json`（与 session-<pid>.json 分开，避免 touch() 覆盖它）。
// 进程死了就不再有唤醒（这是本工具与 auto_schedule 的分界：跨进程用 auto_schedule）。
export type TimerEntry = {
	id: string;
	dueAt: number;
	note: string;
	createdAt: string;
	/** 谁排的：agent 工具 / TUI `/timer` / CLI `pi-auto timer`。 */
	source?: string;
	/** 排这条时的会话 cwd：同一个 cwd 的待响计时器默认互斥（见 supersedePendingTimers）。 */
	cwd?: string;
};

/**
 * 同一个 cwd 只留一个待响计时器（默认语义）。
 *
 * 2026-12-05 事故（y700-elden / lobcorp 各一次）：一轮里每到 checkpoint 就再排一个 `auto_timer`，
 * 旧条目没人撤 ⇒ 6 条 dueAt 挤在 15 分钟内，到点各塞一条 mailbox，同一个收口动作被叫 4 次。
 * 那条活只要一次唤醒就够：新点覆盖旧点（`stack: true` 才允许并存）。
 */
export function supersedePendingTimers(
	list: TimerEntry[],
	entry: TimerEntry,
): { list: TimerEntry[]; replaced: TimerEntry[] } {
	const key = (t: TimerEntry) => t.cwd ?? "";
	const replaced = list.filter((t) => key(t) === key(entry) && t.id !== entry.id);
	return { list: [...list.filter((t) => !replaced.includes(t)), entry], replaced };
}

export function timersRoot(): string {
	return path.join(autoRoot(), "timers");
}

/** 外部（`/timer`、`pi-auto timer`）只往这里丢请求文件，权威列表仍由会话插件独占。 */
export function timersReqRoot(): string {
	return path.join(timersRoot(), "req");
}

export function timersReqDir(pid: number = process.pid): string {
	return path.join(timersReqRoot(), String(pid));
}

export function timersPath(pid: number = process.pid): string {
	return path.join(timersRoot(), `${pid}.json`);
}

export function readTimers(pid: number = process.pid): TimerEntry[] {
	try {
		const raw = JSON.parse(fs.readFileSync(timersPath(pid), "utf8"));
		if (!Array.isArray(raw)) return [];
		return raw.filter((t) => t && typeof t.dueAt === "number" && typeof t.id === "string") as TimerEntry[];
	} catch {
		return [];
	}
}

/** 清掉「持有者 pid 已经不在了」的计时器文件（崩溃/重启留下的孤儿，不参与唤醒）。 */
export function pruneDeadTimerFiles(isAlive: (pid: number) => boolean = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM = 进程在但不属于我们；只把 ESRCH 当死亡
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}): number {
	let removed = 0;
	let files: string[] = [];
	try {
		files = fs.readdirSync(timersRoot());
	} catch {
		return 0;
	}
	for (const file of files) {
		const m = /^(\d+)\.json$/.exec(file);
		if (!m) continue;
		const pid = Number(m[1]);
		if (pid === process.pid) continue;
		if (isAlive(pid)) continue;
		try {
			fs.rmSync(path.join(timersRoot(), file), { force: true });
			removed += 1;
		} catch {
			/* ignore */
		}
	}
	return removed;
}

export function writeTimers(list: TimerEntry[], pid: number = process.pid): void {
	try {
		fs.mkdirSync(timersRoot(), { recursive: true });
		const file = timersPath(pid);
		if (!list.length) {
			fs.rmSync(file, { force: true });
			return;
		}
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`);
		fs.renameSync(tmp, file);
	} catch {
		/* 写不进去就少一次唤醒，不阻断会话 */
	}
}

/**
 * 认「多久之后」：25m / 90s / 2h / 150min / 25分钟 / 1天。
 * 只吃相对时长；绝对时点归 auto_schedule（不要在会话里挂一个跨进程的钟）。
 */
export function parseAfter(raw: string, now = new Date()): Date {
	const s = String(raw ?? "")
		.trim()
		.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
		.replace(/^\+/, "")
		.toLowerCase();
	const m = /^(\d+)\s*(毫秒|秒钟|秒|分钟|分|小时|钟头|天|ms|s|sec|secs|second|seconds|min|mins|minute|minutes|m|h|hr|hrs|hour|hours|d|day|days)$/.exec(s);
	if (!m) throw new Error(`认不出时长：${raw}（例：25m / 90s / 2h / 150min）`);
	const n = Number(m[1]);
	const u = m[2];
	const ms = /^(ms|毫秒)/.test(u)
		? 1
		: /^(s|sec|second)/.test(u) || /秒/.test(u)
		? 1_000
		: /^(m|min|minute)/.test(u) || /分/.test(u)
			? 60_000
			: /^(h|hr|hour)/.test(u) || /小时|钟头/.test(u)
				? 3_600_000
				: 86_400_000;
	return new Date(now.getTime() + n * ms);
}

/** 计时器一律走 auto_schedule 的上限：会话内 setTimeout 只可靠到几小时~几天。 */
export const MAX_TIMER_MS = 7 * 86_400_000;

// ---------------------------------------------------------------- 后台命令（完成即唤醒）
//
// `auto_bg` = 「跑一条长命令，跑完叫我」：脱离会话起进程（pi 退出也不受影响），
// 命令结束时写 rc 文件，会话内 5 s 一轮的轻量轮询发现 rc 落盘 ⇒ 走 pi-mailbox 唤醒。
// 与 auto_timer 的区别：那个按钟点叫，这个按「命令真的结束」叫（跑批/编译/长测试）。
export type BgJob = {
	id: string;
	pid: number;
	command: string;
	cwd: string;
	log: string;
	rcFile: string;
	startedAt: string;
};

export function bgRoot(): string {
	return path.join(autoRoot(), "bg");
}

export function bgIndexPath(pid: number = process.pid): string {
	return path.join(bgRoot(), `${pid}.json`);
}

export function readJobs(pid: number = process.pid): BgJob[] {
	try {
		const raw = JSON.parse(fs.readFileSync(bgIndexPath(pid), "utf8"));
		return Array.isArray(raw) ? (raw as BgJob[]) : [];
	} catch {
		return [];
	}
}

export function writeJobs(list: BgJob[], pid: number = process.pid): void {
	try {
		fs.mkdirSync(bgRoot(), { recursive: true });
		const file = bgIndexPath(pid);
		if (!list.length) {
			fs.rmSync(file, { force: true });
			return;
		}
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`);
		fs.renameSync(tmp, file);
	} catch {
		/* ignore */
	}
}

// ---------------------------------------------------------------- 交接线（上下文 30–40% 且本轮 idle）
//
// 2026-12-05 用户口径：「全天候 agent 自动化 = 一个 agent 做完本轮把活交给下一轮」。
// 所以交接不能只靠模型自己记得（规则 23 写在文档里，实测会话照样一路干到 80%+）。判据放在
// `agent_before_settle`（本轮真的 idle 了）：
//   - 无人值守会话（keepAlive）：把「续轮草稿」换成「交接草稿」——本会话只写 brief 并
//     `session_handoff`，交接后新会话接着干（上下文回到 ~0）；
//   - 手开会话：只 `ui.notify` 提一句，不注入消息、不触发新一轮；
//   - `PI_AUTO_HANDOFF=auto`：插件按仓内事实自己拼 mechanical brief 并派 `/handoff-new`
//     （默认 `remind`，auto 需要 pi-agent-handoff 已装）。
// 读数一律用 `ctx.getContextUsage()`（与 footer/context_usage 同一个数），unknown 就什么都不做。
export const HANDOFF_DEFAULT_AT = 35;
export type HandoffMode = "off" | "remind" | "auto";

export function handoffThreshold(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env.PI_AUTO_HANDOFF_AT ?? "");
	return Number.isFinite(raw) && raw > 0 && raw < 100 ? raw : HANDOFF_DEFAULT_AT;
}

export function handoffMode(env: NodeJS.ProcessEnv = process.env): HandoffMode {
	const raw = String(env.PI_AUTO_HANDOFF ?? "").trim().toLowerCase();
	return raw === "off" || raw === "auto" || raw === "remind" ? (raw as HandoffMode) : "remind";
}

/** 百分比掉回「阈值 − 5」以下才重新武装（压缩后不该一直催交接）。 */
export const HANDOFF_REARM_DROP = 5;
/**
 * 交接冷却：10 分钟内不重复交接。防的是「阈值配得比新会话基线还低」时的乒乓
 * （每次交接出来的新会话一 settle 就又超线 ⇒ 无限换会话）。
 */
export const HANDOFF_COOLDOWN_MS = 10 * 60_000;

export function handoffCoolingDown(lastHandoffAt: string | null | undefined, now = Date.now(), cooldownMs = HANDOFF_COOLDOWN_MS): boolean {
	if (!lastHandoffAt) return false;
	const at = Date.parse(lastHandoffAt);
	if (!Number.isFinite(at)) return false;
	return now - at < cooldownMs;
}

/** 本轮要不要发交接提醒：0 = 不用，1 = 首次提醒，2 = 提醒过仍未交接（升级）。 */
export function handoffStage(percent: number | null, threshold: number, reminded: number): 0 | 1 | 2 {
	if (percent === null || !Number.isFinite(percent)) return 0;
	if (percent < threshold) return 0;
	return reminded >= 1 ? 2 : 1;
}

export function handoffContinuationText(round: number, percent: number, threshold: number, stage: number): string {
	const pct = `${percent.toFixed(1)}%`;
	if (stage >= 2) {
		return (
			`【pi-auto 交接线·升级】上下文 ${pct}（阈值 ${threshold}%），上一轮已经提醒过交接但还没交接。` +
			"本会话**不要再开新活**：把手上状态写成自包含 brief（背景与已定决策、绝对路径、待办、验收判据）" +
			"并立刻 `session_handoff({brief, goal})`。交接失败（brief 写不出来）比上下文耗尽便宜得多；" +
			"确实已经全部收口、只剩人工门，才 `auto_switch({action:\"off\", note:\"…\"})` 收工。"
		);
	}
	return (
		`【pi-auto 续轮 #${round} · 交接线】上下文 ${pct}（阈值 ${threshold}%）。` +
		"先把这单交给新会话再继续：调 `session_handoff({brief, goal})`，brief 必须自包含" +
		"（背景与已定决策、绝对路径、待办、验收判据），因为新会话看不到这段对话；交接后新会话接着推进。" +
		"不要把剩下的活继续压在本会话里。"
	);
}

// ---------------------------------------------------------------- idle 轻推（不做 loop）
//
// 2026-12-05 用户口径：不要「消息刚结束就把 agent 唤醒」的无节制续轮。`auto_switch on` 现在只表示
// 「允许本会话被 idle 超时轻推叫醒」：settle 时**不再 continue**，idle 到点才经 pi-mailbox 递一条；
// 当天有界（默认 5 分钟起、×3 退避、最多 3 次），投递通道仍归 pi-mailbox。
export const IDLE_NUDGE_DEFAULT_MS = 5 * 60_000;
export const IDLE_NUDGE_MAX_DEFAULT = 3;
export const IDLE_NUDGE_BACKOFF = 3;

/** `PI_AUTO_IDLE_NUDGE`：首次 idle 等待（5m / 90s / 25m；0/off = 关）。 */
export function idleNudgeMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = String(env.PI_AUTO_IDLE_NUDGE ?? "").trim().toLowerCase();
	if (!raw) return IDLE_NUDGE_DEFAULT_MS;
	if (raw === "0" || raw === "off" || raw === "false" || raw === "no") return 0;
	try {
		return parseAfter(raw, new Date(0)).getTime();
	} catch {
		return IDLE_NUDGE_DEFAULT_MS;
	}
}

/** `PI_AUTO_IDLE_NUDGE_MAX`：每个会话每天最多推几次（0 = 关）。 */
export function idleNudgeMax(env: NodeJS.ProcessEnv = process.env): number {
	const raw = String(env.PI_AUTO_IDLE_NUDGE_MAX ?? "").trim();
	if (raw === "") return IDLE_NUDGE_MAX_DEFAULT;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : IDLE_NUDGE_MAX_DEFAULT;
}

/** 第 attempt 次（0 起）要等多久；null = 当天用尽/关闭（不再推）。 */
export function idleNudgeDelay(attempt: number, baseMs: number, max: number): number | null {
	if (baseMs <= 0 || max <= 0 || attempt < 0 || attempt >= max) return null;
	return baseMs * IDLE_NUDGE_BACKOFF ** attempt;
}

export function idleNudgeText(attempt: number, max: number, waitedMin: number): string {
	return (
		`【pi-auto idle 轻推 ${attempt}/${max}】本会话已经 idle ${waitedMin} 分钟，开关仍开。` +
		"还有自己能推进的活就接着做（不问、不等确认）；要等批次/CI 用 `auto_timer` / `auto_bg`，不要轮内 `sleep`；" +
		'确实做完或只剩人工/审批/环境门就 `auto_switch({action:"off", note:"…"})` 收工。'
	);
}

/** 交接提醒也走 mailbox（提醒，不强制续轮）：stage 2 = 提醒过还没交接，口径升级。 */
export function handoffNudgeText(percent: number, threshold: number, stage: number): string {
	const head =
		stage >= 2
			? `【pi-auto 交接线·升级】上下文 ${percent.toFixed(1)}% ≥ ${threshold}%，上一轮提醒过交接但还没交接。`
			: `【pi-auto 交接线】上下文 ${percent.toFixed(1)}% ≥ ${threshold}%。`;
	return (
		`${head}本会话不要再开新活：写自包含 brief（背景与已定决策、绝对路径、待办、验收判据）后调 ` +
		'`session_handoff({brief, goal})`；确实全部收口、只剩人工门才 `auto_switch({action:"off"})`。'
	);
}

// ---------------------------------------------------------------- 批次交接（会话完成 ≠ 项目完成）
//
// 2026-12-05 实测的两难：agent 把「本会话这一批」干完了（预算内能调度的批次做完了，或剩下的都要人），
// 按完成语义它该收工 —— 但它一 `off`，pi-auto 就把目录 retire 掉、当天不再拉起，而项目其实还有不依赖人的待办；
// 反过来逼它「再找点活干」是把一个会话当无限流水线，上下文会烂。正确出口是**交棒**：
// 本会话按完成语义结束，把「已完成（不要重做）」+「项目剩余（先核实）」写成 brief，换一个新会话接着做。

/** 每天最多自动交棒几次：默认 **-1 = 不限制**；0 = 关掉自动交棒；N>0 = 上限（`PI_AUTO_RENEW_MAX`）。 */
export const RENEW_MAX_DEFAULT = -1;
export function renewCap(env: NodeJS.ProcessEnv = process.env): number {
	const raw = String(env.PI_AUTO_RENEW_MAX ?? "").trim();
	if (raw === "") return RENEW_MAX_DEFAULT;
	const n = Number(raw);
	return Number.isFinite(n) && n >= -1 ? Math.floor(n) : RENEW_MAX_DEFAULT;
}

/** 交棒前的最小间隔（同进程连续交棒防乒乓；`PI_AUTO_RENEW_MIN_GAP_MS`）。 */
export const RENEW_MIN_GAP_MS = 60_000;
export function renewMinGap(env: NodeJS.ProcessEnv = process.env): number {
	const raw = String(env.PI_AUTO_RENEW_MIN_GAP_MS ?? "").trim();
	const n = Number(raw);
	return raw !== "" && Number.isFinite(n) && n >= 0 ? n : RENEW_MIN_GAP_MS;
}

export type RenewFacts = {
	/** 本会话这批做完了什么（agent 写的 1-3 行）= 新会话的「不要重做」清单。 */
	done: string;
	/** 项目剩余的不依赖人的待办：指针（文件 + 章节）或一句具体任务。 */
	todo?: string;
	/** 卡人的项（等用户；新会话不要再试）。 */
	human?: string;
	/** 今天早先批次已完成（跨会话累计）。 */
	history?: string[];
};

/** 交棒 brief：只写「可核实的事实 + agent 明确声明」，不替 agent 判断还剩多少活。 */
export function renewBrief(
	cwd: string,
	sessionId: string,
	facts: RenewFacts,
	exec: (file: string, args: string[]) => string = (file, args) =>
		execFileSync(file, args, { cwd, timeout: 5_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
): string {
	const git = (args: string[]): string => {
		try {
			return exec("git", args).trim();
		} catch {
			return "";
		}
	};
	const commits = git(["log", "--oneline", "-5"]) || "（不是 git 仓或没有提交）";
	const dirty = git(["status", "--short"]);
	const dirtyLine = dirty ? dirty.split("\n").slice(0, 20).join("\n") : "（工作树干净）";
	const candidates = ["AGENTS.md", "TODO.md", "PLAN.md", "BACKLOG.md", "ROADMAP.md", ".pi/plans"];
	const found = candidates.filter((f) => {
		try {
			fs.statSync(path.join(cwd, f));
			return true;
		} catch {
			return false;
		}
	});
	const pointers = found.length ? found.map((f) => path.join(cwd, f)).join("\n  - ") : "（仓内没找到 AGENTS/TODO/PLAN，向上游/记忆里找）";
	const history = (facts.history ?? []).filter(Boolean);
	return [
		`# 会话批次交接（pi-auto：上一个会话已完成它这一批）`,
		"",
		`来源会话 ${sessionId}，cwd ${cwd}，交接时刻 ${new Date().toISOString()}。`,
		"",
		"**这不是项目完成**：上一个会话按「本会话完成」语义收工（预算内该调的批次做完了 / 剩下的都要人），",
		"项目仍有不依赖人的待办，所以交棒给新会话，而不是停掉这个目录。",
		"",
		"## 上一个会话已完成（**不要重做**）",
		facts.done.trim(),
		...(history.length ? ["", "## 今天早先批次已完成（同一目录，累计；同样不要重做）", ...history.map((h) => `- ${h}`)] : []),
		"",
		"## 项目剩余（不依赖人）—— 先核实它还在，再动手",
		facts.todo?.trim() || "（上一个会话没写指针：先按下面「单一出处」自己找不依赖人的待办；找不到就按收工处理）",
		"",
		"## 单一出处（先读这些，别凭这段 brief 猜）",
		`  - ${pointers}`,
		"",
		"## 卡人的项（不要再试，等用户）",
		facts.human?.trim() || "（无）",
		"",
		"## 最近提交（git log --oneline -5）",
		commits,
		"",
		"## 工作树（未提交改动，前 20 行）",
		dirtyLine,
		"",
		"## 口径",
		"- 你是无人值守会话：不问问题、不等确认；按仓内 AGENTS.md 与规则推进，自己只做编排 + 复核。",
		"- **第一件事**：核实上面「项目剩余」是否仍然成立（git log / 文件 / gate.sh）。已无活 ⇒ `auto_switch({action:\"off\", note:\"已无剩余\"})` 收工，**不要**再交棒。",
		"- 做完这一批同理：`auto_switch({action:\"handoff\", done:\"…\", todo:\"…\"})` 交棒给下一个会话；只剩人工门就 `off`。",
		"- 要等（批次/CI/长命令）用 `auto_timer` / `auto_bg`，不要轮内 `sleep`。",
	].join("\n");
}

/** 机械 brief（`PI_AUTO_HANDOFF=auto` 用）：只写仓内**可核实的事实**，不编状态。 */
export function mechanicalBrief(
	cwd: string,
	sessionId: string,
	percent: number,
	threshold: number,
	exec: (file: string, args: string[]) => string = (file, args) =>
		execFileSync(file, args, { cwd, timeout: 5_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
): string {
	const git = (args: string[]): string => {
		try {
			return exec("git", args).trim();
		} catch {
			return "";
		}
	};
	const commits = git(["log", "--oneline", "-5"]) || "（不是 git 仓或没有提交）";
	const dirty = git(["status", "--short"]);
	const dirtyLine = dirty ? dirty.split("\n").slice(0, 20).join("\n") : "（工作树干净）";
	const candidates = ["AGENTS.md", "TODO.md", "PLAN.md", "BACKLOG.md", "ROADMAP.md", ".pi/plans"];
	const found = candidates.filter((f) => {
		try {
			fs.statSync(path.join(cwd, f));
			return true;
		} catch {
			return false;
		}
	});
	const pointers = found.length ? found.map((f) => path.join(cwd, f)).join("\n  - ") : "（仓内没找到 AGENTS/TODO/PLAN，向上游/记忆里找）";
	return [
		`# 自动交接（pi-auto：上下文 ${percent.toFixed(1)}% ≥ ${threshold}%）`,
		"",
		`上一个会话已经 idle，上下文到线 ⇒ 由 pi-auto 自动交接。来源会话 ${sessionId}，cwd ${cwd}。`,
		"",
		"## 先读这些（单一出处，别凭这段 brief 猜）",
		`  - ${pointers}`,
		"",
		"## 最近提交（git log --oneline -5）",
		commits,
		"",
		"## 工作树（未提交改动，前 20 行）",
		dirtyLine,
		"",
		"## 接下来怎么干",
		"- 这是无人值守会话：不问问题、不等确认；按仓内 AGENTS/规则 18 分层推进，自己只做编排 + 复核。",
		"- 先核现状（git status / 日志 / 子代理 / 待办文件），再决定这条线的下一步；口径不确定先查记忆/技能。",
		"- 要等（批次/CI/长命令）用 `auto_timer` / `auto_bg`，不要轮内 `sleep`；做完或只剩人工门就 `auto_switch({action:\"off\", note:\"…\"})`。",
	].join("\n");
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export default function (pi: ExtensionAPI) {
	if (inChildProcess()) return;
	let state: AutoState | undefined;
	let inflight = false;
	let nudgeTimer: ReturnType<typeof setTimeout> | undefined;
	let nudgeAttempts = 0;
	let lastOutcome = "completed";
	// 今日补充的跨项目二次确认：key = scope\u0000text，值为过期时刻（会话内有效，不跨进程）
	const pendingToday = new Map<string, number>();
	const TODAY_CONFIRM_TTL_MS = 10 * 60_000;
	// 计时器/后台命令的运行期句柄（磁盘状态是权威，这里只是“到点提醒”的定时器）
	const timerHandles = new Map<string, ReturnType<typeof setTimeout>>();
	let bgPoller: ReturnType<typeof setInterval> | undefined;
	// idle 轻推句柄（settle 时排，到点走 mailbox；不做 loop）
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	/** 上一次 off 清场的结果，供工具/命令回报（不影响状态文件）。 */
	let lastCleared: { timers: number; files: number } | null = null;
	// 外部计时器请求轮询（`/timer`、`pi-auto timer` 只写请求文件）
	let timerPoller: ReturnType<typeof setInterval> | undefined;
	// 最近一次会话 ctx（idle 到点时用来判「是不是真的 idle」）
	let ctxRef: ExtensionContext | undefined;
	// 本轮 settle 后要派出去的交接 brief（auto = 上下文到线自动交接；renew = 批次完成交棒）
	let pendingHandoff: { text: string; kind: "auto" | "renew" } | undefined;
	// 首装配置（惰性读）：第一次 setup 写盘并把 defaultOn 用于本会话初始开关
	let firstRun: { justInstalled: boolean; cfg: AutoConfig } | undefined;

	/**
	 * 首次运行就把配置写盘（= 「安装」时刻），并返回本进程用的那份。
	 * `PI_AUTO_DAEMON_STATE=ok|missing` 只给离线自测用（不碰 systemctl）。
	 */
	const ensureFirstRun = (): { justInstalled: boolean; cfg: AutoConfig } => {
		if (firstRun) return firstRun;
		let cfg = readConfig();
		const justInstalled = !cfg;
		if (!cfg) {
			cfg = {
				version: 1,
				installedAt: new Date().toISOString(),
				defaultOn: envDefaultOn(),
				daemonRemindedAt: null,
				daemonOk: null,
			};
			writeConfig(cfg);
		}
		firstRun = { justInstalled, cfg };
		return firstRun;
	};

	/** 守护进程体检：每次会话启动都查（底栏要准），提醒只发首次。 */
	const checkDaemonOnce = (ctx: ExtensionContext, now: AutoState): void => {
		if (process.env.PI_AUTO_SKIP_DAEMON_CHECK === "1") return;
		const fake = (process.env.PI_AUTO_DAEMON_STATE ?? "").trim().toLowerCase();
		const daemon: DaemonState =
			fake === "ok"
				? { installed: true, enabled: true, active: true, ok: true }
				: fake === "missing"
					? { installed: false, enabled: false, active: false, ok: false }
					: probeDaemon();
		const cur = ensureFirstRun();
		const notice = firstRunNotice(cur.cfg, daemon);
		const next: AutoConfig = { ...cur.cfg, daemonOk: daemon.ok, daemonRemindedAt: notice ? new Date().toISOString() : cur.cfg.daemonRemindedAt };
		if (next.daemonOk !== cur.cfg.daemonOk || next.daemonRemindedAt !== cur.cfg.daemonRemindedAt) writeConfig(next);
		firstRun = { justInstalled: cur.justInstalled, cfg: next };
		audit({ kind: "daemon-probe", cwd: now.cwd, ...daemon, reminded: Boolean(notice) });
		if (!notice) return;
		try {
			ctx.ui?.notify?.(notice, "warning");
		} catch {
			/* print/json 模式没有通知面 */
		}
		audit({ kind: "first-run-notice", cwd: now.cwd, boot: now.boot, ...daemon });
	};

	/** 与 footer / context_usage 同一个数；拿不到就是 null（不猜）。 */
	const contextPercent = (ctx: ExtensionContext): number | null => {
		try {
			const usage = ctx.getContextUsage?.();
			const pct = usage?.percent;
			return typeof pct === "number" && Number.isFinite(pct) ? pct : null;
		} catch {
			return null;
		}
	};

	/** auto 模式要求 pi-agent-handoff 已装：settings 里没有就当 remind，别派一个不存在的命令。 */
	const handoffExtensionInstalled = (): boolean => {
		try {
			const raw = fs.readFileSync(path.join(agentDir(), "settings.json"), "utf8");
			return /pi-agent-handoff/.test(raw);
		} catch {
			return false;
		}
	};

	const fireTimer = (entry: TimerEntry): void => {
		timerHandles.delete(entry.id);
		writeTimers(readTimers().filter((t) => t.id !== entry.id));
		paintStatus();
		const at = formatLocal(new Date(entry.dueAt));
		const lateMin = Math.max(0, Math.round((Date.now() - entry.dueAt) / 60_000));
		enqueueMailbox(
			`【pi-auto 计时器】到点（${at}）${lateMin >= 2 ? `，迟到 ${lateMin} 分钟` : ""}：${entry.note}\n` +
				"先核实状态：这单若已完成，只回一句确认 + `auto_timer cancel all` + `auto_switch off`，别重做一遍。" +
				"开关仍开且活没完就接着推进；等的东西还没好就再 `auto_timer` 排下一次（默认会替换掉本 cwd 的旧计时器）。",
			{
				cwd: entry.cwd,
				kind: "timer",
				// 同一 cwd 的计时器唤醒只该有一次：叠着的旧件由 enqueueMailbox 就地替换。
				dedupeKey: `timer:${entry.cwd ?? ""}`,
				// 到点后 20 分钟还没被投递（会话忙完一整轮 / 已 off）= 过期指令，扣下更好
				ttlMs: TIMER_STALE_MS,
			},
		);
		audit({ kind: "timer-fired", id: entry.id, dueAt: at, note: entry.note.slice(0, 120), cwd: entry.cwd, lateMin });
		// 等到的东西到了 = 新证据：当天的 idle 预算重新起算（不叠一次 idle 轻推）
		clearIdle();
		resetIdleBudget("timer-fired");
	};

	const armTimer = (entry: TimerEntry): void => {
		const prev = timerHandles.get(entry.id);
		if (prev) clearTimeout(prev);
		const delay = Math.max(0, entry.dueAt - Date.now());
		const handle = setTimeout(() => fireTimer(entry), delay);
		(handle as unknown as { unref?: () => void }).unref?.();
		timerHandles.set(entry.id, handle);
		paintStatus();
	};

	/** 后台任务完成轮询：只在有活任务时挂一个 5 s 的 unref 定时器。 */
	const refreshBgPoller = (): void => {
		if (bgPoller) {
			clearInterval(bgPoller);
			bgPoller = undefined;
		}
		if (!readJobs().length) return;
		const pollMs = Number(process.env.PI_AUTO_BG_POLL_MS ?? "");
		const interval = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 5_000;
		bgPoller = setInterval(() => {
			const jobs = readJobs();
			if (!jobs.length) {
				refreshBgPoller();
				return;
			}
			let changed = false;
			const keep: BgJob[] = [];
			for (const job of jobs) {
				let rc: string | undefined;
				try {
					rc = fs.readFileSync(job.rcFile, "utf8").trim();
				} catch {
					rc = undefined;
				}
				if (rc === undefined) {
					keep.push(job);
					continue;
				}
				changed = true;
				let tail = "";
				try {
					tail = fs.readFileSync(job.log, "utf8").slice(-800).trim();
				} catch {
					tail = "（日志读不到）";
				}
				enqueueMailbox(
					`【pi-auto 后台命令结束】${job.command}\n` +
						`  rc=${rc}  日志：${job.log}\n` +
						(tail ? `  日志尾：\n${tail}\n` : "") +
						"开关仍开就接着收这单（读数/收口/提交）；做完才 `auto_switch({action:\"off\"})`。",
				);
				audit({ kind: "bg-done", id: job.id, rc, log: job.log, command: job.command.slice(0, 120) });
			}
			if (changed) {
				writeJobs(keep);
				paintStatus();
				clearIdle();
				resetIdleBudget("bg-done");
			}
		}, interval);
		(bgPoller as unknown as { unref?: () => void }).unref?.();
	};

	// ---- idle 轻推（不做 loop）------------------------------------------
	const clearIdle = (): void => {
		if (idleTimer) {
			clearTimeout(idleTimer);
			idleTimer = undefined;
		}
		if (state?.idleDueAt) {
			state = { ...state, idleDueAt: null };
			writeState(state);
		}
	};

	/** 有新证据（计时器到点 / 后台命令结束 / 人重新 on）⇒ 当天的 idle 预算重新起算。 */
	const resetIdleBudget = (reason: string): void => {
		if (!state) return;
		const cur = state;
		state = { ...cur, idleNudges: 0, idleDate: localDate(new Date()), idleDueAt: null };
		writeState(state);
		audit({ kind: "idle-reset", reason, cwd: cur.cwd });
	};

	const fireIdle = (): void => {
		idleTimer = undefined;
		const cur = state ?? readState(process.pid);
		if (!cur || !cur.keepAlive) return;
		if (cur.idleDueAt) {
			state = { ...cur, idleDueAt: null };
			writeState(state);
		}
		if (retiredToday(cur.cwd)) return;
		let busy = false;
		try {
			busy = ctxRef?.isIdle?.() === false;
		} catch {
			busy = false;
		}
		if (busy) {
			audit({ kind: "idle-skip", reason: "busy", cwd: cur.cwd });
			return;
		}
		if (readTimers().length || readJobs().length) {
			audit({ kind: "idle-skip", reason: "pending", cwd: cur.cwd });
			return;
		}
		const base = idleNudgeMs();
		const max = idleNudgeMax();
		const day = localDate(new Date());
		const used = cur.idleDate === day ? (cur.idleNudges ?? 0) : 0;
		const waited = idleNudgeDelay(used, base, max);
		if (waited === null) {
			audit({ kind: "idle-exhausted", used, max, cwd: cur.cwd });
			return;
		}
		// 次数本身有界（默认 3 次/天），不设 dedupeKey：留痕比省一条消息重要
		enqueueMailbox(idleNudgeText(used + 1, max, Math.max(1, Math.round(waited / 60_000))), { cwd: cur.cwd, kind: "idle" });
		const nextDelay = idleNudgeDelay(used + 1, base, max);
		state = {
			...cur,
			idleDate: day,
			idleNudges: used + 1,
			idleDueAt: nextDelay === null ? null : new Date(Date.now() + nextDelay).toISOString(),
			updatedAt: new Date().toISOString(),
		};
		writeState(state);
		audit({ kind: "idle-nudge", attempt: used + 1, max, cwd: cur.cwd });
		if (nextDelay === null) {
			audit({ kind: "idle-exhausted", used: used + 1, max, cwd: cur.cwd });
			return;
		}
		idleTimer = setTimeout(fireIdle, nextDelay);
		(idleTimer as unknown as { unref?: () => void }).unref?.();
	};

	const armIdle = (cur: AutoState): void => {
		const base = idleNudgeMs();
		const max = idleNudgeMax();
		const day = localDate(new Date());
		const used = cur.idleDate === day ? (cur.idleNudges ?? 0) : 0;
		const delay = idleNudgeDelay(used, base, max);
		if (delay === null) {
			clearIdle();
			audit({ kind: "idle-off", used, max, cwd: cur.cwd });
			return;
		}
		if (idleTimer) clearTimeout(idleTimer);
		state = { ...cur, idleDate: day, idleDueAt: new Date(Date.now() + delay).toISOString() };
		writeState(state);
		idleTimer = setTimeout(fireIdle, delay);
		(idleTimer as unknown as { unref?: () => void }).unref?.();
		audit({ kind: "idle-armed", attempt: used, delayMs: delay, cwd: cur.cwd });
	};

	// ---- 底栏状态段（auto 开关 + 本轮计数 + 排着的计时器/后台命令）--------
	// 底栏空间小：`auto on #12 tm2@15:06 bg1` = 开关 on、本轮计数 12、2 个计时器最早 15:06 到点、1 个后台命令。
	// 只读磁盘（定时器/后台入口都会调它刷新），拿不到 ctx 就什么也不做。
	const paintStatus = (ctx?: ExtensionContext): void => {
		const c = ctx ?? ctxRef;
		if (!c || !state) return;
		const bits = [`auto ${state.keepAlive ? "on" : "off"}`];
		// 守护进程不在（首次提醒过的那个体检结果）：常驻 `svc!`，免得「以为自动拉起在跑」
		if (firstRun?.cfg.daemonOk === false) bits.push("svc!");
		if (state.rounds) bits.push(`#${state.rounds}`);
		const timers = readTimers();
		if (timers.length) {
			const next = Math.min(...timers.map((t) => t.dueAt));
			bits.push(`tm${timers.length}@${formatLocal(new Date(next)).slice(11)}`);
		}
		const jobs = readJobs();
		if (jobs.length) bits.push(`bg${jobs.length}`);
		try {
			c.ui?.setStatus?.(STATUS_KEY, bits.join(" "));
		} catch {
			/* print/json 模式没有状态行 */
		}
	};

	// ---- 外部计时器请求（`/timer` / `pi-auto timer` 只丢请求文件，不抢写权威列表）----
	const reconcileTimers = (): void => {
		const disk = readTimers();
		const ids = new Set(disk.map((t) => t.id));
		for (const [id, h] of [...timerHandles]) {
			if (ids.has(id)) continue;
			clearTimeout(h);
			timerHandles.delete(id);
		}
		for (const t of disk) {
			if (timerHandles.has(t.id)) continue;
			if (t.dueAt <= Date.now()) fireTimer(t);
			else armTimer(t);
		}
		paintStatus();
	};

	const drainTimerRequests = (): void => {
		let files: string[] = [];
		try {
			files = fs.readdirSync(timersReqDir()).filter((f) => f.endsWith(".json"));
		} catch {
			return;
		}
		if (!files.length) return;
		let list = readTimers();
		let handled = 0;
		for (const file of files.sort()) {
			const full = path.join(timersReqDir(), file);
			try {
				const req = JSON.parse(fs.readFileSync(full, "utf8")) as {
					action?: string;
					id?: string;
					after?: string;
					dueAt?: number;
					note?: string;
					source?: string;
					cwd?: string;
				};
				const action = String(req.action ?? "set");
				if (action === "cancel") {
					const id = String(req.id ?? "all");
					list = id === "all" ? [] : list.filter((t) => t.id !== id);
					audit({ kind: "timer-cancel", id, source: req.source ?? "cli", cwd: state?.cwd });
				} else if (action === "set") {
					const dueAt =
						Number.isFinite(req.dueAt) && Number(req.dueAt) > 0
							? Number(req.dueAt)
							: req.after
								? parseAfter(req.after).getTime()
								: Number.NaN;
					if (!Number.isFinite(dueAt)) throw new Error("缺 dueAt/after");
					if (dueAt - Date.now() > MAX_TIMER_MS) throw new Error("超过 7 天上限");
					const entry: TimerEntry = {
						id: `tm-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
						dueAt,
						note: String(req.note ?? "").slice(0, 280) || "（外部计时器）",
						createdAt: new Date().toISOString(),
						source: req.source === "tui" ? "tui" : "cli",
						cwd: req.cwd ? String(req.cwd) : state?.cwd,
					};
					// 外部入口（/timer、CLI）也守「同 cwd 单计时器」，否则用户连敲几次同样会叠一堆。
					const sup = supersedePendingTimers(list, entry);
					list = sup.list;
					for (const t of sup.replaced) {
						const h = timerHandles.get(t.id);
						if (h) clearTimeout(h);
						timerHandles.delete(t.id);
					}
					if (sup.replaced.length) {
						audit({ kind: "timer-superseded", ids: sup.replaced.map((t) => t.id), by: entry.id, cwd: entry.cwd });
					}
					audit({
						kind: "timer-set",
						id: entry.id,
						dueAt: formatLocal(new Date(dueAt)),
						note: entry.note.slice(0, 120),
						source: entry.source,
						cwd: state?.cwd,
					});
				} else {
					throw new Error(`未知 action：${action}`);
				}
				fs.rmSync(full, { force: true });
				handled += 1;
			} catch (error) {
				audit({ kind: "timer-request-failed", file, error: String(error) });
				try {
					fs.renameSync(full, `${full}.bad`);
				} catch {
					/* ignore */
				}
			}
		}
		if (!handled) return;
		writeTimers(list);
		reconcileTimers();
	};

	const refreshTimerPoller = (): void => {
		if (timerPoller) {
			clearInterval(timerPoller);
			timerPoller = undefined;
		}
		const raw = Number(process.env.PI_AUTO_TIMER_POLL_MS ?? "");
		const interval = Number.isFinite(raw) && raw > 0 ? raw : 3_000;
		timerPoller = setInterval(drainTimerRequests, interval);
		(timerPoller as unknown as { unref?: () => void }).unref?.();
	};

	const touch = (ctx: ExtensionContext, patch: Partial<AutoState> = {}): AutoState => {
		ctxRef = ctx;
		const now = new Date().toISOString();
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? "unknown";
		state ??= {
			pid: process.pid,
			cwd: ctx.cwd,
			slug: slugFor(ctx.cwd),
			sessionId,
			boot: isBootSession(),
			// 首装默认开（配置里的 defaultOn）；托管会话恒开；`PI_AUTO_DEFAULT_ON=0` 可关 —— 不许静默自己续轮
			keepAlive: initialKeepAlive(ensureFirstRun().cfg),
			rounds: 0,
			outcome: "completed",
			phase: "start",
			lastNudgeAt: null,
			startedAt: now,
			updatedAt: now,
		};
		state = { ...state, ...patch, cwd: ctx.cwd, slug: slugFor(ctx.cwd), sessionId, updatedAt: now };
		writeState(state);
		paintStatus(ctx);
		return state;
	};

	/**
	 * 收工清场：撤掉本会话所有待响计时器，并扣掉信箱里还没投递的 pi-auto 件。
	 *
	 * 2026-12-05 事故：y700-elden 19:11 收工时盘上只有 1 条未响计时器可撤，另外 5 条早已 fired、
	 * 消息躺在 inbox 里等下一轮投递 —— off 之后照样被自己的旧指令叫醒 4 次。off 必须是完整收工信号，
	 * 不能只管 keepAlive。
	 */
	const clearPendingForOff = (cwd: string): { timers: number; files: number } => {
		const before = readTimers();
		const keep = before.filter((t) => t.cwd && t.cwd !== cwd);
		for (const t of before) {
			if (keep.includes(t)) continue;
			const h = timerHandles.get(t.id);
			if (h) clearTimeout(h);
			timerHandles.delete(t.id);
		}
		if (keep.length !== before.length) writeTimers(keep);
		const mailboxRoot = process.env.PI_AUTO_MAILBOX_DIR?.trim() || path.join(os.homedir(), ".pi", "agent", "mailbox");
		const { files } = purgeAutoMailbox(path.join(mailboxRoot, "inbox", String(process.pid)), cwd);
		paintStatus();
		return { timers: before.length - keep.length, files };
	};

	const setKeepAlive = (ctx: ExtensionContext, enabled: boolean, by: "agent" | "command" | "retired", note?: string): AutoState => {
		const next = touch(ctx, { keepAlive: enabled });
		if (enabled) {
			unretire(next.cwd);
			// 人/agent 重新 on = 重新授权：当天 idle 次数重新起算
			clearIdle();
			resetIdleBudget("switch-on");
		} else {
			if (next.boot) retire(next.cwd, note?.trim() || by, { sessionId: next.sessionId, pid: next.pid, boot: next.boot });
			const cleared = clearPendingForOff(next.cwd);
			lastCleared = cleared;
			if (cleared.timers || cleared.files) audit({ kind: "off-cleared", by, cwd: next.cwd, ...cleared });
		}
		audit({ kind: enabled ? "on" : "off", by, cwd: next.cwd, note: note ?? null, rounds: next.rounds });
		return next;
	};

	const scheduleNudge = (now: AutoState, reason: string): void => {
		if (nudgeTimer) return;
		const max = nudgeMax();
		// 有界：错误轻推用尽就闭嘴（否则「推一轮→又错→再推」会无限打转）
		if (max <= 0 || nudgeAttempts >= max) {
			audit({ kind: "nudge-exhausted", reason, attempt: nudgeAttempts, max, cwd: now.cwd });
			return;
		}
		const override = Number(process.env.PI_AUTO_NUDGE_DELAY_MS ?? "");
		const delay = Number.isFinite(override) && override >= 0 ? override : NUDGE_DELAYS[Math.min(nudgeAttempts, NUDGE_DELAYS.length - 1)];
		nudgeAttempts += 1;
		audit({ kind: "nudge-scheduled", reason, delayMs: delay, attempt: nudgeAttempts, cwd: now.cwd });
		const text =
			`【pi-auto 轻推】上一轮${reason === "aborted" ? "被中断" : "因上游/工具错误结束"}（第 ${nudgeAttempts} 次）。` +
			"开关仍开：先看现状（git status / 日志 / 子代理），再继续推进；确实收工才 `auto_switch({action:\"off\"})`。";
		nudgeTimer = setTimeout(() => {
			nudgeTimer = undefined;
			// 不设 dedupeKey：错误轻推是有意的递增尝试（第 N 次），重复由 pi-mailbox 投递时合成一条
			enqueueMailbox(text, { cwd: now.cwd, kind: "nudge" });
			audit({ kind: "nudge-enqueued", reason, attempt: nudgeAttempts });
		}, delay);
		(nudgeTimer as unknown as { unref?: () => void }).unref?.();
	};

	// ---------------------------------------------------------------- 开关
	pi.registerTool({
		name: "auto_switch",
		label: "无人值守会话开关",
		description:
			"pi-auto 的会话开关（不做 loop：不会一轮结束就唤醒）：on = 允许本会话在 idle 超时（默认 5m，当天有界）后被 pi-mailbox 轻推；" +
			"off = 本会话收工（服务当天不再为这份需求拉起本目录，需求/今日补充/预约变了才重新拉起；同时撤掉待响计时器、扣下未投递消息）；" +
			"handoff = 本会话按完成语义收工、但**项目还有不依赖人的待办** ⇒ 写 brief 交棒给新会话（目录不 retire、开关保持 on）；" +
			"status = 看开关/本轮计数/待排计时器。",
		promptSnippet: "无人值守会话开关（pi-auto）：要接着干就 on，收工就 off，本会话干完而项目还有活就 handoff",
		promptGuidelines: [
			"还有自己能做的活 → `auto_switch({action:\"on\"})`（无人值守会话默认已开）；不要用轮内 sleep 等，要等就用下面的计时器。",
			"收工或只剩人工/审批/环境门 → `auto_switch({action:\"off\", note:\"原因\"})`：这是唯一的收工信号（关的是**本会话**，服务当天不再为同一份需求拉起本目录）；",
			"**本会话这一批干完了、但项目还有不依赖人的待办**（预算内该调的批次到了 / 剩下的全卡人）→ `auto_switch({\"action\":\"handoff\", done:\"本会话完成了什么\", todo:\"剩余待办的指针\"})`：交棒给新会话；别硬撑同一个会话找活，也别 off 掉整个项目。",
			"等 CI/子代理/分钟级 ⇒ `auto_timer({after:\"25m\"})`；等一条长命令 ⇒ `auto_bg({command:…})`（都是调完就结束本轮，不要 `bash sleep`）；",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["on", "off", "handoff", "status"], description: "on | off | handoff | status" },
				note: { type: "string", description: "写进审计/retired 的一句话（收工原因/下一步）" },
				done: { type: "string", description: "handoff 必填：本会话这批做完了什么（1-3 行，新会话的「不要重做」清单）" },
				todo: { type: "string", description: "handoff 建议填：项目剩余的非人工待办（文件+章节指针，或一句具体任务）" },
				human: { type: "string", description: "handoff 可选：卡人的项（新会话不要再试）" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as { action?: string; note?: string; done?: string; todo?: string; human?: string };
			const action = String(p.action ?? "status");
			const note = String(p.note ?? "").trim();
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

			// 批次交接：本会话按完成语义收工，但项目还有不依赖人的待办 ⇒ 换新会话接着做。
			// 只对无人值守会话做：手开会话换掉的是用户眼前的窗口，得他自己决定（提示用 session_handoff）。
			if (action === "handoff") {
				const done = String(p.done ?? "").trim();
				if (!done) {
					return fail('handoff 需要 done：本会话这批做完了什么（1-3 行，会成为新会话的「不要重做」清单）。只收工用 action="off"。');
				}
				const todo = String(p.todo ?? "").trim();
				const human = String(p.human ?? "").trim();
				const now = touch(ctx);
				const day = localDate(new Date());
				const used = now.renewDate === day ? (now.renewCount ?? 0) : 0;
				const history = now.renewDate === day ? (now.renewDone ?? []) : [];
				const cap = renewCap();
				// 退化成 off 的四种情况：手开会话 / 没装 handoff 扩展 / 关掉了 renew / 今天次数用尽
				const degrade = (why: string) => {
					lastCleared = null;
					const next = setKeepAlive(ctx, false, "agent", `handoff→off：${why}`);
					const cleared = lastCleared as { timers: number; files: number } | null;
					audit({ kind: "renew-degraded", reason: why, cwd: now.cwd, used, cap });
					return {
						content: [
							{
								type: "text" as const,
								text:
									`pi-auto：本会话已收工（keepAlive=false）——${why}，交棒没有发生。` +
									(cleared && (cleared.timers || cleared.files)
										? `\n  顺手清场：撤掉 ${cleared.timers} 个计时器、扣下 ${cleared.files} 条未投递消息。`
										: "") +
									`\n  已完成清单仍记在审计里（renew-degraded：${done.slice(0, 80)}）。`,
							},
						],
						details: { degraded: why, state: next, cleared },
					};
				};
				if (!now.boot) {
					return {
						content: [
							{
								type: "text" as const,
								text:
									"pi-auto：这是手开会话，交棒会换掉你眼前的窗口，交给用户决定 ⇒ 没有自动交接。" +
									'\n  该走 `session_handoff({brief, goal})`；只收工用 action="off"。',
							},
						],
						details: { skipped: "interactive" },
					};
				}
				if (!handoffExtensionInstalled()) return degrade("pi-agent-handoff 未装（settings.json 里没有）");
				if (cap === 0) return degrade("PI_AUTO_RENEW_MAX=0（关掉了自动交棒）");
				if (cap > 0 && used >= cap) return degrade(`今天已经自动交棒 ${used} 次（上限 ${cap}），不再乒乓`);
				const gap = renewMinGap();
				const since = now.lastRenewAt ? Date.now() - Date.parse(now.lastRenewAt) : Number.POSITIVE_INFINITY;
				if (Number.isFinite(since) && since < gap) return degrade(`距上次交棒 ${Math.round(since / 1000)}s < ${Math.round(gap / 1000)}s`);

				const brief = renewBrief(now.cwd, ctx.sessionManager?.getSessionId?.() ?? "unknown", { done, todo, human, history });
				// 交棒前清场：计时器/信箱里都是**本会话**的等待，新会话自己会重排
				const cleared = clearPendingForOff(now.cwd);
				const next = touch(ctx, {
					phase: "renew",
					renewCount: used + 1,
					renewDate: day,
					renewDone: [...history, done].slice(-8),
					lastRenewAt: new Date().toISOString(),
				});
				pendingHandoff = { text: brief, kind: "renew" };
				audit({
					kind: "renew-requested",
					cwd: now.cwd,
					used: used + 1,
					cap,
					todo: todo.slice(0, 200),
					human: human.slice(0, 200),
					briefBytes: Buffer.byteLength(brief, "utf8"),
				});
				return {
					content: [
						{
							type: "text" as const,
							text:
								`pi-auto：本轮结束后交棒（今天第 ${used + 1}${cap > 0 ? `/${cap}` : ""} 次${cap > 0 ? "" : "，不设上限"}）——目录**不 retire**、开关保持 on，新会话接着做。\n` +
								`  brief ${Buffer.byteLength(brief, "utf8")} 字节：已完成（不要重做）+ 项目剩余（先核实）+ 卡人项 + 最近提交/工作树。\n` +
								(todo ? `  剩余待办：${todo.slice(0, 120)}\n` : "  ⚠ 没写 todo：新会话会自己按 AGENTS/TODO/PLAN 找，找不到就按收工处理。\n") +
								(cleared.timers || cleared.files
									? `  顺手清场：撤掉 ${cleared.timers} 个计时器、扣下 ${cleared.files} 条未投递消息（新会话会重排）。\n`
									: "") +
								"  现在结束这一轮即可，不要再开新活；交棒由 settle 时的 `/handoff-new` 完成。",
						},
					],
					details: { state: next, brief, cleared, renew: { used: used + 1, cap } },
				};
			}
			if (action === "on" || action === "off") {
				lastCleared = null;
				const next = setKeepAlive(ctx, action === "on", "agent", note);
				const cleared = lastCleared as { timers: number; files: number } | null;
				return {
					content: [
						{
							type: "text" as const,
							text:
								`pi-auto：keepAlive=${next.keepAlive}（本轮计数 ${next.rounds}）。` +
								(next.keepAlive
									? "本轮结束不会被立刻唤醒；idle 超时（默认 5m，当天有界）才轻推一次。等东西用 auto_timer/auto_bg，收工记得 off。"
									: "本会话已收工：不再被轻推。服务今天不再为这份需求拉起本目录（改 projects[].prompt、写今日补充、预约到点或 `pi-auto on` 才会重新拉起）。" +
										(cleared && (cleared.timers || cleared.files)
											? `\n  顺手清场：撤掉 ${cleared.timers} 个待响计时器、扣下 ${cleared.files} 条未投递的 pi-auto 消息（收工后不会再被旧指令叫醒）。`
											: "")),
						},
					],
					details: { state: next, cleared },
				};
			}
			const now = touch(ctx);
			const pending = readPlan().schedules;
			return {
				content: [
					{
						type: "text" as const,
						text:
							`pi-auto：keepAlive=${now.keepAlive}，轮次=${now.rounds}，phase=${now.phase}，boot=${now.boot}，预约=${pending.length} 条，状态文件 ${statePath(now.pid)}` +
							(pending.length ? `\n${pending.map(describeSchedule).join("\n")}` : ""),
					},
				],
				details: { state: now, schedules: pending },
			};
		},
	});

	// ---------------------------------------------------------------- 预约入口
	pi.registerTool({
		name: "auto_schedule",
		label: "预约无人值守自动化",
		description:
			"给 pi-auto 预约到点自动开工的会话（直接写 plan.json，不用手改 JSON）。" +
			"action=add + mode=once ⇒ 只触发一次，触发后这条 prompt 从 plan.json 删除（消费即清理）；" +
			"mode=recurring ⇒ 每天到点触发，prompt 长期保留（不改就不变）。" +
			"when 认『明天 07:40』『2026-12-06 07:40』『07:40』『+90m』『每天 07:40』；" +
			"action=list 查看，action=cancel 取消（id 或 all），action=off/on 暂停/恢复。",
		promptSnippet:
			"预约到点自动化（pi-auto）：auto_schedule({action:\"add\", mode:\"once\"|\"recurring\", when, prompt, dir?})",
		promptGuidelines: [
			"要『明早/明晚到点自己开工这单』→ `auto_schedule({action:\"add\", mode:\"once\", when:\"明天 07:40\", prompt:\"这单具体要干什么\"})`；一次性 prompt 触发后自动从 plan.json 删除。",
			"要『每天这个点都干』→ `auto_schedule({action:\"add\", mode:\"recurring\", when:\"每天 07:40\", prompt:\"长期需求\"})`；这条 prompt 不改就不变。",
			"用户说『明天提醒我/明早接着搞』而你能自己到点开干 ⇒ 用本工具预约，而不是让用户写 JSON 或装 timer。",
			"预约不影响当前会话：`auto_switch` 只管本会话续轮；预约交给 pi-auto-daemon 排班。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["add", "list", "cancel", "off", "on"], description: "add | list | cancel | off | on" },
				mode: { type: "string", enum: ["once", "recurring"], description: "once=触发一次后清理；recurring=每天持续（长期 prompt）" },
				when: { type: "string", description: "『明天 07:40』『2026-12-06 07:40』『+90m』；recurring 用『每天 07:40』或『07:40』" },
				prompt: { type: "string", description: "到点交给 agent 的任务文本（once 触发后删除；recurring 长期保留）" },
				dir: { type: "string", description: "项目目录，默认当前会话 cwd" },
				id: { type: "string", description: "cancel/off/on 的目标 id；cancel 也接受 \"all\"" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as { action?: string; mode?: string; when?: string; prompt?: string; dir?: string; id?: string };
			const action = String(p.action ?? "list");
			const file = planFile();
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

			if (action === "list") {
				const plan = readPlan();
				const body = plan.schedules.length ? plan.schedules.map(describeSchedule).join("\n") : "  （没有预约）";
				audit({ kind: "schedule-list", count: plan.schedules.length, cwd: ctx.cwd });
				return {
					content: [{ type: "text" as const, text: `pi-auto 预约（${file}）：\n${body}` }],
					details: { file, schedules: plan.schedules },
				};
			}

			if (action === "add") {
				const prompt = String(p.prompt ?? "").trim();
				if (!prompt) return fail("add 需要 prompt：到点要 agent 干什么");
				const dir = resolveDir(String(p.dir ?? "") || ctx.cwd);
				if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return fail(`目录不存在：${dir}`);
				let when: WhenResult;
				try {
					when = parseWhen(String(p.when ?? ""), new Date(), p.mode as ScheduleMode | undefined);
				} catch (error) {
					return fail(`认不出 when：${(error as Error).message}`);
				}
				const now = new Date();
				const entry: Schedule = {
					id: newScheduleId(now),
					dir,
					mode: when.mode,
					prompt,
					at: localIso(when.at),
					atEpoch: Math.floor(when.at.getTime() / 1000),
					time: when.time ?? null,
					enabled: true,
					createdAt: localIso(now),
					firedAt: null,
					lastFiredDay: null,
					createdBy: "agent",
				};
				try {
					updatePlan((plan) => {
						plan.schedules = plan.schedules.filter((s) => s.id !== entry.id);
						plan.schedules.push(entry);
					});
				} catch (error) {
					return fail(`写 plan.json 失败：${String(error)}`);
				}
				const late = when.at.getTime() <= now.getTime() ? "（时点已过，下一 tick 会立刻触发）" : "";
				audit({ kind: "schedule-add", id: entry.id, mode: entry.mode, dir, at: entry.at, cwd: ctx.cwd });
				return {
					content: [
						{
							type: "text" as const,
							text:
								`已预约 ${entry.id}\n` +
								`  模式：${entry.mode === "recurring" ? `每天 ${entry.time}（长期 prompt，不改就不变）` : `${entry.at} 触发一次（触发后 prompt 自动清理）`}\n` +
								`  目录：${dir}\n  任务：${prompt}${late}\n` +
								`  plan.json：${file}（daemon 每 60s 扫一次）`,
						},
					],
					details: { schedule: entry, file },
				};
			}

			if (action === "cancel") {
				const id = String(p.id ?? "").trim();
				if (!id) return fail('cancel 需要 id（用 list 查），或 id="all" 清空全部预约');
				let removed = 0;
				try {
					updatePlan((plan) => {
						const before = plan.schedules.length;
						plan.schedules = id === "all" ? [] : plan.schedules.filter((s) => s.id !== id);
						removed = before - plan.schedules.length;
					});
				} catch (error) {
					return fail(`写 plan.json 失败：${String(error)}`);
				}
				audit({ kind: "schedule-cancel", id, removed, cwd: ctx.cwd });
				if (!removed) return fail(`没有这条预约：${id}（用 action=list 看现存 id）`);
				return { content: [{ type: "text" as const, text: `已取消 ${removed} 条预约（${id}）` }], details: { id, removed } };
			}

			if (action === "on" || action === "off") {
				const id = String(p.id ?? "").trim();
				if (!id) return fail(`${action} 需要 id`);
				let found = false;
				const want = action === "on";
				try {
					updatePlan((plan) => {
						plan.schedules = plan.schedules.map((s) => {
							if (s.id !== id) return s;
							found = true;
							return { ...s, enabled: want };
						});
					});
				} catch (error) {
					return fail(`写 plan.json 失败：${String(error)}`);
				}
				if (!found) return fail(`没有这条预约：${id}`);
				audit({ kind: `schedule-${action}`, id, cwd: ctx.cwd });
				return { content: [{ type: "text" as const, text: `预约 ${id}：enabled=${want}` }], details: { id, enabled: want } };
			}

			return fail(`未知 action：${action}（add | list | cancel | off | on）`);
		},
	});

	// ---------------------------------------------------------------- 今日补充入口
	pi.registerTool({
		name: "auto_today",
		label: "今日补充（pi-auto）",
		description:
			"写 pi-auto 的今日补充（plan.json 的 today.prompt，当天会随首条消息/邮箱投给会话，跨天自动清空）。" +
			"作用域默认 = 当前会话 cwd（天然隔离）：只影响本项目的会话。" +
			"要写别的项目或广播（all:true）会被拦一次——必须用同样参数再调一次才生效；" +
			"覆盖别人已占用的今日补充也要二次确认。action=show 看当前补充与作用域，action=clear 清空。" +
			"需要每个项目都有自己的一份时用 auto_schedule（schedules 是 per-dir，没有这个限制）。",
		promptSnippet: "今日补充（pi-auto）：auto_today({action:\"set\", text:\"…\"}) 默认只给本项目",
		promptGuidelines: [
			"本项目的当日补充 → `auto_today({action:\"set\", text})`，不用给 dir（默认本会话 cwd）。",
			"跨项目广播/写别的仓会被拦一次并警告：确认确实要这样，再用同样参数调第二次（否则不会生效）。",
			"要多个项目各自的到点任务 → `auto_schedule`（每条带 dir），不要用广播的今日补充代替。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["set", "show", "clear"], description: "set | show | clear" },
				text: { type: "string", description: "今日补充正文（action=set 必填）" },
				dir: { type: "string", description: "作用域目录（默认本会话 cwd）" },
				all: { type: "boolean", description: "广播给所有 enabled 项目（需二次确认）" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as { action?: string; text?: string; dir?: string; all?: boolean };
			const action = String(p.action ?? "show");
			const file = planFile();
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
			const today = localDate(new Date());

			if (action === "show") {
				const plan = readPlan();
				const t = plan.today;
				const fresh = t.date === today && (t.prompt ?? "") !== "";
				return {
					content: [
						{
							type: "text" as const,
							text: fresh
								? `今日补充（${t.date}）：作用域=${t.dir ? t.dir : "广播：所有 enabled 项目"}\n已投递：${(t.deliveredTo ?? []).join(", ") || "还没有"}\n正文：${t.prompt}`
								: `今天（${today}）还没有今日补充。plan.json：${file}`,
						},
					],
					details: { file, today: t },
				};
			}

			// 作用域：all ⇒ 广播（""）；显式 dir ⇒ 那个目录；默认 = 本会话 cwd
			const scope = p.all ? "" : resolveDir(String(p.dir ?? "") || ctx.cwd);

			if (action === "clear") {
				const plan = readPlan();
				const check = checkTodayWrite(plan, scope, ctx.cwd, "", today);
				if (check.needsConfirm) {
					const key = `clear\u0000${scope}`;
					const until = pendingToday.get(key) ?? 0;
					if (until < Date.now()) {
						pendingToday.set(key, Date.now() + TODAY_CONFIRM_TTL_MS);
						audit({ kind: "today-guard", action: "clear", reason: check.reason, scope, cwd: ctx.cwd });
						return fail(
							`已拦截清空：${check.reason}。\n确认要清空就用同样参数再调一次（10 分钟内有效）。`,
						);
					}
					pendingToday.delete(key);
				}
				updatePlan((draft) => {
					draft.today = { date: "", dir: "", prompt: "", hash: "", deliveredTo: [] };
				});
				audit({ kind: "today-clear", scope, cwd: ctx.cwd });
				return { content: [{ type: "text" as const, text: "今日补充已清空（今天不会再投递）" }], details: { file } };
			}

			if (action !== "set") return fail(`未知 action：${action}（set | show | clear）`);
			const text = String(p.text ?? "").trim();
			if (!text) return fail("set 需要 text：今天的补充正文");

			const plan = readPlan();
			const check = checkTodayWrite(plan, scope, ctx.cwd, text, today);
			if (check.needsConfirm) {
				const key = `${scope}\u0000${text}`;
				const until = pendingToday.get(key) ?? 0;
				if (until < Date.now()) {
					pendingToday.set(key, Date.now() + TODAY_CONFIRM_TTL_MS);
					audit({ kind: "today-guard", action: "set", reason: check.reason, scope, cwd: ctx.cwd });
					return fail(
						`已拦截写入：${check.reason}。\n` +
							`本会话 cwd=${ctx.cwd}，默认只能写本项目的今日补充。\n` +
							`确实要这样，就用**完全相同的参数**再调一次 auto_today（10 分钟内有效，第二次直接生效）。`,
					);
				}
				pendingToday.delete(key);
			}

			const hash = todayHash(text, scope);
			let planAfter: PlanFile;
			try {
				planAfter = updatePlan((draft) => {
					draft.today = { date: today, dir: scope, prompt: text, hash, deliveredTo: [] };
				});
			} catch (error) {
				return fail(`写 plan.json 失败：${String(error)}`);
			}
			// 与 CLI 同义：新的补充 = 重新授权，清掉作用域内 enabled 项目当天的 retired
			for (const proj of planAfter.projects) {
				const dir = proj.dir ? resolveDir(proj.dir) : "";
				if (!dir || !proj.enabled) continue;
				if (proj.until && proj.until < today) continue;
				if (scope === "" || dir === scope) unretire(dir);
			}
			audit({ kind: "today-set", scope, len: text.length, confirmed: Boolean(check.needsConfirm), cwd: ctx.cwd });
			return {
				content: [
					{
						type: "text" as const,
						text:
							`今日补充已设置（${today}，明天自动清空）\n` +
							`  作用域：${scope ? scope : "广播：所有 enabled 项目"}\n` +
							`  hash：${hash}\n  正文：${text.length > 200 ? `${text.slice(0, 200)}…` : text}\n` +
							`  plan.json：${file}（daemon 下一 tick 投给作用域内的会话）`,
					},
				],
				details: { file, today: planAfter.today },
			};
		},
	});

	// ---------------------------------------------------------------- 计时器入口
	pi.registerTool({
		name: "auto_timer",
		label: "会话内计时器",
		description:
			"给自己排一个到点唤醒（不阻塞、不烧 token）：调完就结束这一轮，到点 pi-mailbox 把会话叫起来。" +
			"等几分钟到几小时都用它，代替 `bash sleep 600`（那个会把整轮堵死、被 abort 就白等）。" +
			"只吃相对时长（25m/90s/2h/150min）；跨进程/明天到点开工用 auto_schedule。" +
			"action=set（需 after）| list | cancel（id 或 all）。用户侧等价入口：TUI `/timer 25m 备注`、CLI `pi-auto timer set 25m [-C 目录]`。",
		promptSnippet: "会话内计时器（pi-auto）：auto_timer({after:\"25m\", note:\"继续看批\"})，然后直接结束这一轮",
		promptGuidelines: [
			"等批次/CI/外部作业几分钟以上 ⇒ `auto_timer({after:\"25m\", note:\"要接着看什么\"})` 然后本轮结束，**不要** `bash sleep 1500`。",
			"到点被叫起来后：先看读数再决定继续等还是收口；要再等就再排一次。",
			"等的是「命令真的结束」⇒ 用 `auto_bg`（按完成叫醒），不要拿固定时长去赌。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["set", "list", "cancel"], description: "set | list | cancel" },
				after: { type: "string", description: "多久之后：25m / 90s / 2h / 150min（最长 7 天）" },
				note: { type: "string", description: "到点时给自己看的一句话：该干什么/该看什么" },
				id: { type: "string", description: "cancel 的目标 id（或 all）" },
				stack: { type: "boolean", description: "允许与本 cwd 已有计时器并存（默认 false = 新点替换旧点）" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as { action?: string; after?: string; note?: string; id?: string; stack?: boolean };
			const action = String(p.action ?? "list");
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
			const describe = (t: TimerEntry) =>
				`  ${t.id}  ${formatLocal(new Date(t.dueAt))}${t.dueAt <= Date.now() ? "（已到点，下一轮会叫）" : ""}\n      ${t.note.replace(/\s+/g, " ").slice(0, 160)}`;

			if (action === "list") {
				const list = readTimers();
				return {
					content: [
						{
							type: "text" as const,
							text: list.length
								? `本会话计时器（${list.length} 个）：\n${list.map(describe).join("\n")}`
								: "本会话没有计时器（auto_timer({action:\"set\", after:\"25m\"}) 排一个）",
						},
					],
					details: { timers: list },
				};
			}

			if (action === "cancel") {
				const id = String(p.id ?? "").trim();
				if (!id) return fail('cancel 需要 id（用 action="list" 查），或 id="all"');
				const before = readTimers();
				const after = id === "all" ? [] : before.filter((t) => t.id !== id);
				for (const t of before) {
					if (id === "all" || t.id === id) {
						const h = timerHandles.get(t.id);
						if (h) clearTimeout(h);
						timerHandles.delete(t.id);
					}
				}
				writeTimers(after);
				paintStatus(ctx);
				audit({ kind: "timer-cancel", id, removed: before.length - after.length, cwd: ctx.cwd });
				if (before.length === after.length) return fail(`没有这个计时器：${id}`);
				return { content: [{ type: "text" as const, text: `已取消 ${before.length - after.length} 个计时器（${id}）` }], details: { id } };
			}

			if (action !== "set") return fail(`未知 action：${action}（set | list | cancel）`);
			const raw = String(p.after ?? p.note ?? "").trim();
			if (!String(p.after ?? "").trim()) return fail('set 需要 after：多久之后叫醒（例：25m / 90s / 2h）');
			let due: Date;
			try {
				due = parseAfter(raw);
			} catch (error) {
				return fail(String((error as Error).message ?? error));
			}
			if (due.getTime() - Date.now() > MAX_TIMER_MS) {
				return fail(`计时器最长 ${MAX_TIMER_MS / 86_400_000} 天；跨天开工请用 auto_schedule（mode:\"once\", when:\"明天 07:40\"）`);
			}
			const entry: TimerEntry = {
				id: `tm-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
				dueAt: due.getTime(),
				note: String(p.note ?? "接着推进手头这单").trim() || "接着推进手头这单",
				createdAt: new Date().toISOString(),
				source: "agent",
				cwd: ctx.cwd,
			};
			const pending = readTimers();
			const sup = p.stack ? { list: [...pending, entry], replaced: [] as TimerEntry[] } : supersedePendingTimers(pending, entry);
			for (const t of sup.replaced) {
				const h = timerHandles.get(t.id);
				if (h) clearTimeout(h);
				timerHandles.delete(t.id);
			}
			writeTimers(sup.list);
			armTimer(entry);
			if (sup.replaced.length) {
				audit({ kind: "timer-superseded", by: entry.id, ids: sup.replaced.map((t) => t.id), cwd: ctx.cwd });
			}
			audit({ kind: "timer-set", id: entry.id, dueAt: formatLocal(due), note: entry.note.slice(0, 120), source: "agent", cwd: ctx.cwd });
			return {
				content: [
					{
						type: "text" as const,
						text:
							`计时器已排：${entry.id} → ${formatLocal(due)}（约 ${Math.round((due.getTime() - Date.now()) / 60_000)} 分钟）\n` +
							(sup.replaced.length
								? `  已替换本 cwd 之前排的 ${sup.replaced.length} 个计时器（${sup.replaced.map((t) => formatLocal(new Date(t.dueAt))).join("、")}）——同一单只留一次唤醒，要并存用 stack:true。\n`
								: "") +
							`  到点会以 pi-mailbox 消息叫醒：${entry.note}\n` +
							"  现在可以直接结束这一轮（不要再 `bash sleep`）；开关仍开就 auto_switch 不管它。到点后 20 分钟内没被投递就当过期扣下。",
					},
				],
				details: { timer: entry, replaced: sup.replaced },
			};
		},
	});

	// ---------------------------------------------------------------- 后台命令入口
	pi.registerTool({
		name: "auto_bg",
		label: "后台命令（完成即唤醒）",
		description:
			"跑一条长命令（跑批/编译/长测试），**命令真的结束**时用 pi-mailbox 叫醒本会话；不等进程数完就结束本轮。" +
			"命令进程与 pi 脱离（pi 退出不影响它），输出写 $PI_CODING_AGENT_DIR/state/auto/bg/<id>/out.log。" +
			"action=run（需 command）| list | tail（需 id）| cancel（id 或 all）。",
		promptSnippet: "后台命令（pi-auto）：auto_bg({command:\"…\"}) 立即返回，命令结束时叫醒本会话",
		promptGuidelines: [
			"等一条长命令（真机批/全量测试/大编译，>5 min）⇒ `auto_bg({command:\"timeout -k 60 9600 bash tools/… \\| tee logs/…\"})`，然后本轮结束，**不要**守着 `sleep`。",
			"命令里必须自带 `timeout -k`（硬规则 14）；被唤醒后先 `auto_bg({action:\"tail\", id})` 看尾巴再决定下一步。",
			"会话被 kill / 进程退出 ⇒ 唤醒丢失（命令照样跑完）；那种场景用 `auto_schedule` 预约到点回收。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["run", "list", "tail", "cancel"], description: "run | list | tail | cancel" },
				command: { type: "string", description: "要跑的命令（bash -c；自带 timeout）" },
				id: { type: "string", description: "tail/cancel 的目标 id（cancel 接受 all）" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as { action?: string; command?: string; id?: string };
			const action = String(p.action ?? "list");
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
			const state = (job: BgJob): string => {
				try {
					return `rc=${fs.readFileSync(job.rcFile, "utf8").trim()}`;
				} catch {
					return "running";
				}
			};

			if (action === "list") {
				const jobs = readJobs();
				return {
					content: [
						{
							type: "text" as const,
							text: jobs.length
								? `本会话后台命令（${jobs.length}）：\n${jobs
										.map((j) => `  ${j.id}  ${state(j)}  ${j.startedAt.slice(11, 16)}  ${j.command.slice(0, 100)}\n      日志：${j.log}`)
										.join("\n")}`
								: "本会话没有后台命令",
						},
					],
					details: { jobs },
				};
			}

			if (action === "tail" || action === "cancel") {
				const id = String(p.id ?? "").trim();
				if (!id) return fail(`${action} 需要 id（用 action="list" 查）`);
				const jobs = readJobs();
				const hit = jobs.filter((j) => (id === "all" ? true : j.id === id));
				if (!hit.length) return fail(`没有这个后台命令：${id}`);
				if (action === "tail") {
					const job = hit[0];
					let tail = "";
					try {
						tail = fs.readFileSync(job.log, "utf8").slice(-4000).trim();
					} catch {
						tail = "（日志还没生成）";
					}
					return {
						content: [{ type: "text" as const, text: `${job.id}  ${state(job)}  ${job.command}\n日志：${job.log}\n---\n${tail}` }],
						details: { job },
					};
				}
				for (const job of hit) {
					try {
						process.kill(-job.pid, "SIGTERM");
					} catch {
						/* 已经死了 */
					}
				}
				writeJobs(jobs.filter((j) => !hit.includes(j)));
				paintStatus(ctx);
				audit({ kind: "bg-cancel", id, removed: hit.length, cwd: ctx.cwd });
				return { content: [{ type: "text" as const, text: `已取消 ${hit.length} 条后台命令（${id}）` }], details: { id } };
			}

			if (action !== "run") return fail(`未知 action：${action}（run | list | tail | cancel）`);
			const command = String(p.command ?? "").trim();
			if (!command) return fail('run 需要 command');
			if (!fs.existsSync(ctx.cwd) || !fs.statSync(ctx.cwd).isDirectory()) return fail(`cwd 不存在：${ctx.cwd}`);
			const id = `bg-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
			const dir = path.join(bgRoot(), id);
			let job: BgJob;
			try {
				fs.mkdirSync(dir, { recursive: true });
				const log = path.join(dir, "out.log");
				const rcFile = path.join(dir, "rc");
				const fd = fs.openSync(log, "a");
				// 用子 shell 包住：命令自己 `exit N`/`set -e` 只退子 shell，不会跳过写 rc
				const child = spawn("/bin/bash", ["-c", `( ${command}\n) ; printf '%s' "$?" > ${shellQuote(rcFile)}`], {
					cwd: ctx.cwd,
					detached: true,
					stdio: ["ignore", fd, fd],
					env: process.env,
				});
				child.unref();
				fs.closeSync(fd);
				job = { id, pid: child.pid ?? -1, command, cwd: ctx.cwd, log, rcFile, startedAt: new Date().toISOString() };
			} catch (error) {
				return fail(`起后台命令失败：${String(error)}`);
			}
			writeJobs([...readJobs(), job]);
			refreshBgPoller();
			paintStatus(ctx);
			audit({ kind: "bg-start", id, pid: job.pid, command: command.slice(0, 160), cwd: ctx.cwd });
			return {
				content: [
					{
						type: "text" as const,
						text:
							`后台命令已起：${id}（pid=${job.pid}，cwd=${job.cwd}）\n` +
							`  日志：${job.log}\n` +
							"  结束时会用 pi-mailbox 叫醒本会话（rc + 日志尾）；现在可以结束这一轮。",
					},
				],
				details: { job },
			};
		},
	});

	pi.registerCommand("auto", {
		description: "pi-auto 开关：/auto on|off|status（首装默认 on；PI_AUTO_DEFAULT_ON=0 可改默认）",
		handler: async (args, ctx) => {
			const action = String(args ?? "").trim() || "status";
			if (action === "on" || action === "off") {
				lastCleared = null;
				const next = setKeepAlive(ctx, action === "on", "command");
				const cleared = lastCleared as { timers: number; files: number } | null;
				ctx.ui?.notify?.(
					`pi-auto：keepAlive=${next.keepAlive}` +
						(!next.keepAlive && cleared && (cleared.timers || cleared.files)
							? `（清场：撤 ${cleared.timers} 个计时器 / 扣 ${cleared.files} 条消息）`
							: ""),
					"info",
				);
				return;
			}
			const now = touch(ctx);
			const pending = readPlan().schedules.length;
			const svc = firstRun?.cfg.daemonOk === false ? "，守护进程缺位（pi-auto service install）" : "";
			ctx.ui?.notify?.(`pi-auto：keepAlive=${now.keepAlive}，轮次=${now.rounds}，预约=${pending} 条${svc}`, "info");
		},
	});

	pi.registerCommand("timer", {
		description: "会话内计时器（不做 loop）：/timer 25m 看批进度 | /timer list | /timer cancel <id|all>",
		handler: async (args, ctx) => {
			const raw = String(args ?? "").trim();
			const parts = raw.split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "").toLowerCase();
			if (!raw || sub === "list" || sub === "ls") {
				const list = readTimers();
				ctx.ui?.notify?.(
					list.length
						? `本会话计时器（${list.length} 个）：\n${list.map((t) => `${t.id}  ${formatLocal(new Date(t.dueAt))}  ${t.note}`).join("\n")}`
						: "本会话没有计时器（/timer 25m 备注）",
					"info",
				);
				return;
			}
			if (sub === "cancel" || sub === "rm") {
				const id = parts[1] ?? "all";
				const before = readTimers();
				const after = id === "all" ? [] : before.filter((t) => t.id !== id);
				writeTimers(after);
				reconcileTimers();
				audit({ kind: "timer-cancel", id, source: "tui", removed: before.length - after.length, cwd: ctx.cwd });
				ctx.ui?.notify?.(`已取消 ${before.length - after.length} 条计时器（${id}）`, "info");
				return;
			}
			let due: Date;
			try {
				due = parseAfter(sub);
			} catch {
				ctx.ui?.notify?.("用法：/timer 25m 备注 | /timer list | /timer cancel <id|all>", "error");
				return;
			}
			if (due.getTime() - Date.now() > MAX_TIMER_MS) {
				ctx.ui?.notify?.("上限 7 天；跟进程走的计时器不适合跨天，跨天开工请用 auto_schedule / pi-auto schedule", "error");
				return;
			}
			touch(ctx);
			const entry: TimerEntry = {
				id: `tm-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
				dueAt: due.getTime(),
				note: parts.slice(1).join(" ") || "（TUI 计时器）",
				createdAt: new Date().toISOString(),
				source: "tui",
			};
			writeTimers([...readTimers(), entry]);
			reconcileTimers();
			audit({ kind: "timer-set", id: entry.id, dueAt: formatLocal(due), note: entry.note.slice(0, 120), source: "tui", cwd: ctx.cwd });
			ctx.ui?.notify?.(`计时器已排：${formatLocal(due)}（${entry.id}）${entry.note}\n到点会经 pi-mailbox 叫醒本会话。`, "info");
		},
	});

	// ---------------------------------------------------------------- 续轮
	pi.on("agent_before_settle", async (event, ctx) => {
		if (inflight) return;
		inflight = true;
		try {
			// 开关以磁盘为准：外部 pi-auto done / 手动改状态要在下一轮生效
			const disk = readState(process.pid);
			if (disk && state && disk.keepAlive !== state.keepAlive) {
				state = { ...state, keepAlive: disk.keepAlive, rounds: disk.rounds ?? state.rounds };
			}
			lastOutcome = event.outcome;
			const now = touch(ctx, { phase: "settle", outcome: event.outcome });
			const pct = contextPercent(ctx);
			const hMode = handoffMode();
			const hAt = handoffThreshold();
			if (pct !== null) {
				touch(ctx, { handoffPercent: pct, contextPercentMax: Math.max(pct, now.contextPercentMax ?? 0) });
			}
			if (!now.keepAlive) {
				// 手开会话：到线只提一句（不注入消息、不触发新一轮），同一条线只提醒一次
				// 已经自己的收工的不再提醒（off 之后 keepAlive=false，别在收工后弹一句「该交接了」）
				if (hMode !== "off" && !retiredToday(now.cwd) && pct !== null && pct >= hAt && (now.handoffStage ?? 0) === 0) {
					touch(ctx, { handoffStage: 1, handoffReminders: 1 });
					try {
						ctx.ui?.notify?.(
							`上下文 ${pct.toFixed(1)}% ≥ ${hAt}%：按规则 23 该准备/执行交接（session_handoff），或把这一轮收口到可交接状态`,
							"info",
						);
					} catch {
						/* print/json 模式没有 UI */
					}
					audit({ kind: "handoff-notify", percent: pct, threshold: hAt, cwd: now.cwd });
				}
				audit({ kind: "skip", reason: "off", cwd: now.cwd, rounds: now.rounds });
				return;
			}
			if (pendingHandoff) {
				// 交棒待发：这一轮结束就会被 /handoff-new 换掉会话，别排 idle 轻推
				clearIdle();
				return;
			}
			if (retiredToday(now.cwd)) {
				setKeepAlive(ctx, false, "retired", "retired file");
				return;
			}
			// 不做 loop：settle 时不再 continue。下面只决定「排不排 idle 轻推 / 发不发交接提醒」。
			if (event.outcome !== "completed") {
				// aborted/error：不改开关，交给 agent_settled 用 mailbox 轻推
				clearIdle();
				return;
			}
			const round = now.rounds + 1;
			const cur = touch(ctx, { rounds: round, phase: "settle" });
			// 交接线：到线用 mailbox 提醒（提醒，不强制续轮）；auto 模式仍按 opt-in 自动派 handoff
			if (hMode !== "off" && pct !== null) {
				if (pct < hAt - HANDOFF_REARM_DROP && (cur.handoffStage ?? 0) > 0) {
					touch(ctx, { handoffStage: 0, handoffReminders: 0 });
					audit({ kind: "handoff-rearm", percent: pct, threshold: hAt, cwd: cur.cwd });
				}
				const stage = handoffStage(pct, hAt, cur.handoffReminders ?? 0);
				const cooldownRaw = String(process.env.PI_AUTO_HANDOFF_COOLDOWN_MS ?? "").trim();
				// 注意：`Number("") === 0`。未设置环境变量时必须回落到默认 10 分钟，不能静默变成「无冷却」
				const cooldownNum = Number(cooldownRaw);
				const cooldown = cooldownRaw === "" || !Number.isFinite(cooldownNum) || cooldownNum < 0 ? HANDOFF_COOLDOWN_MS : cooldownNum;
				if (stage > 0 && handoffCoolingDown(cur.lastHandoffAt, Date.now(), cooldown)) {
					// 刚交接完（同一进程换会话）就别再提醒一次
					audit({ kind: "handoff-cooldown", percent: pct, threshold: hAt, lastHandoffAt: cur.lastHandoffAt, cwd: cur.cwd });
				} else if (stage > 0) {
					const auto = hMode === "auto" && handoffExtensionInstalled();
					touch(ctx, {
						phase: "handoff",
						handoffStage: stage,
						handoffReminders: (cur.handoffReminders ?? 0) + 1,
						handoffPercent: pct,
						lastHandoffAt: new Date().toISOString(),
					});
					clearIdle();
					nudgeAttempts = 0;
					audit({ kind: "handoff-nudge", percent: pct, threshold: hAt, stage, mode: hMode, auto, round, cwd: cur.cwd });
					if (auto) {
						// 直接自动化交接：brief 由插件按仓内事实拼，settle 后派 /handoff-new，不需要模型再跑一轮
						pendingHandoff = {
							kind: "auto",
							text: mechanicalBrief(ctx.cwd, ctx.sessionManager?.getSessionId?.() ?? "unknown", pct, hAt),
						};
						audit({ kind: "handoff-auto-pending", percent: pct, threshold: hAt, stage, briefBytes: Buffer.byteLength(pendingHandoff.text, "utf8") });
						return;
					}
					enqueueMailbox(handoffNudgeText(pct, hAt, stage), { cwd: cur.cwd, kind: "handoff" });
					return;
				}
			}
			// 有排着的计时器/后台命令 ⇒ 它们到点会叫醒，不再叠一次 idle 轻推
			const pendingTimers = readTimers();
			const pendingJobs = readJobs();
			if (pendingTimers.length || pendingJobs.length) {
				clearIdle();
				const nextDue = pendingTimers.length ? Math.min(...pendingTimers.map((t) => t.dueAt)) : 0;
				audit({
					kind: "timer-wait",
					cwd: cur.cwd,
					timers: pendingTimers.length,
					jobs: pendingJobs.length,
					next: nextDue ? formatLocal(new Date(nextDue)) : null,
				});
				return;
			}
			// 没有等待件：不续轮，排一次 idle 轻推（当天有界，到点由 pi-mailbox 叫醒）
			armIdle(touch(ctx, { phase: "idle-wait" }));
			return;
		} finally {
			inflight = false;
		}
	});

	pi.on("agent_settled", async (event, ctx) => {
		// 用户在 agent 宣布交棒之后按了 Esc（aborted）⇒ 撤回这次交棒：换会话是重动作，不能拿被中断的意图去执行。
		if (pendingHandoff && event.aborted) {
			audit({ kind: "renew-cancelled", reason: "aborted", kindPrev: pendingHandoff.kind, cwd: ctx.cwd });
			pendingHandoff = undefined;
			return;
		}
		if (pendingHandoff) {
			const { text: brief, kind } = pendingHandoff;
			pendingHandoff = undefined;
			try {
				pi.sendUserMessage(`/handoff-new ${brief}`, { expandPromptTemplates: true });
				audit({
					kind: kind === "renew" ? "renew-handoff" : "handoff-auto",
					cwd: ctx.cwd,
					percent: contextPercent(ctx),
					briefBytes: Buffer.byteLength(brief, "utf8"),
				});
			} catch (error) {
				audit({ kind: kind === "renew" ? "renew-handoff-failed" : "handoff-auto-failed", cwd: ctx.cwd, error: String(error) });
				// 交棒发不出去就不能把目录留在「on 但没人在跑」：退化成正常收工（写 retired，服务今晚不再拉起）
				if (kind === "renew") setKeepAlive(ctx, false, "agent", "交棒失败，退回收工");
			}
			return;
		}
		const now = touch(ctx, { phase: "settled" });
		if (!now.keepAlive) return;
		if (retiredToday(now.cwd)) {
			setKeepAlive(ctx, false, "retired", "retired file");
			return;
		}
		if (lastOutcome === "completed" && !event.aborted) return;
		if (event.aborted && !nudgeOnAbort()) {
			// 人按 Esc / 宿主主动 abort：这是「停」的信号，不是「接着干」。
			// 以前对 aborted 也轻推 ⇒ 用户按 Esc 恰好换来 15s 后一条「继续推进」，越按越推。
			// 现在默认不推，并把错误轻推的计数清零（人就在键盘前，不能算失败退避）。
			nudgeAttempts = 0;
			// aborted 会跳过 agent_before_settle，这里补一下：别让早先排着的 idle watchdog 5 分钟后又把会话推起来。
			clearIdle();
			if (nudgeTimer) {
				// 已经排着的错误轻推也作废：人已经回来接手了。
				clearTimeout(nudgeTimer);
				nudgeTimer = undefined;
				audit({ kind: "nudge-cancelled", reason: "aborted", cwd: now.cwd });
			}
			audit({ kind: "nudge-skip", reason: "aborted", cwd: now.cwd });
			return;
		}
		scheduleNudge(now, event.aborted ? "aborted" : "error");
	});

	pi.on("turn_end", async (event, ctx) => {
		if (event.outcome === "completed") nudgeAttempts = 0;
		touch(ctx, { outcome: event.outcome });
	});

	pi.on("session_start", async (_event, ctx) => {
		const now = touch(ctx, { phase: "start" });
		audit({ kind: "session-start", cwd: now.cwd, boot: now.boot, keepAlive: now.keepAlive, firstInstall: ensureFirstRun().justInstalled });
		// 首装提醒 + 守护进程体检（底栏 svc! 用；提醒只发一次）
		checkDaemonOnce(ctx, now);
		// 恢复磁盘上的计时器（跨 /new、/resume 与崩溃重启）；过期的立即叫一次
		const pruned = pruneDeadTimerFiles();
		if (pruned) audit({ kind: "timer-prune", removed: pruned, cwd: now.cwd });
		// 磁盘是权威：恢复计时器、接管外部请求（`/timer` / `pi-auto timer`）
		reconcileTimers();
		refreshTimerPoller();
		drainTimerRequests();
		// 跨 /new / 交接残留的 idle 句柄一律作废（下一轮 settle 重新排）
		clearIdle();
		refreshBgPoller();
		paintStatus(ctx);
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (idleTimer) {
			clearTimeout(idleTimer);
			idleTimer = undefined;
		}
		if (timerPoller) {
			clearInterval(timerPoller);
			timerPoller = undefined;
		}
		if (nudgeTimer) {
			clearTimeout(nudgeTimer);
			nudgeTimer = undefined;
		}
		for (const h of timerHandles.values()) clearTimeout(h);
		timerHandles.clear();
		if (bgPoller) {
			clearInterval(bgPoller);
			bgPoller = undefined;
		}
		// 进程真退出（quit）才丢计时器；`/reload`、`/new`、交接、resume/fork 都是同一进程换实例，
		// 计时器要留着：新实例的 session_start 从磁盘重新 arm（reload 曾把计时器拆掉）。
		if (event.reason === "quit") writeTimers([]);
		if (!state) return;
		audit({ kind: "session-end", cwd: state.cwd, rounds: state.rounds, keepAlive: state.keepAlive, reason: event.reason });
		if (!state.keepAlive) {
			if (state.boot) {
				retire(state.cwd, `session_shutdown:${event.reason}`, { sessionId: state.sessionId, pid: state.pid, boot: state.boot });
			}
			try {
				fs.rmSync(statePath(state.pid), { force: true });
			} catch {
				/* ignore */
			}
		}
	});
}
