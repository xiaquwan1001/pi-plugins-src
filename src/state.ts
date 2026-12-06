/**
 * pi-auto 的**状态/契约层**（2026-12-05 审计后从 extensions/pi-auto.ts 拆出）：
 * 文件契约（session-<pid>.json / retired / plan.json / timers / bg / audit）、
 * 与之配套的纯函数（slug、工单指纹、调度解析、时限解析、交接阈值…），以及对外工具的参数校验。
 *
 * 这一层不 import 宿主 pi API，也不发消息（唯一投递通道是 pi-mailbox 的文件信箱）：
 * `extensions/pi-auto.ts` 只保留「什么时候做什么」的钩子与工具注册。
 */
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";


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

export const STATUS_KEY = "pi-auto";
/** 托管会话的判据（新名 + 兼容旧名）。 */
const BOOT_ENV = ["PI_AUTO_SESSION_ID", "PI_BOOT_SESSION_ID", "PI_RUN_DIR", "PI_GUARD_DIR"] as const;
/** 上游/工具错误结束后的 mailbox 轻推间隔（ms）：15s → 30s → 1m → 2m → 5m，之后固定 5m。 */
export const NUDGE_DELAYS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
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

/**
 * 共享状态根（session/retired/plan/timers/bg/audit）。
 * 必须与 lib.sh:PI_AUTO_AGENT_STATE 同名同义：`PI_AUTO_AGENT_STATE` || `<agentDir>/state/auto`。
 * `PI_AUTO_STATE_DIR` 是 CLI 的运行态/日志根（`pi_state_file`/`sid.*`/`.locks`），不参与这里。
 */
export function autoRoot(): string {
	return process.env.PI_AUTO_AGENT_STATE?.trim() || path.join(agentDir(), "state", "auto");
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

export function localDate(d: Date): string {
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
/** 守护进程 unit 名：`PI_AUTO_DAEMON_UNIT` 可改（非 systemd 部署 / 多实例 / 换名时底栏与首访提醒不至于永远 svc!）。 */
export function daemonUnit(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_AUTO_DAEMON_UNIT?.trim() || DAEMON_UNIT;
}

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
export function probeDaemon(run: (args: string[]) => UnitProbe = (args) => systemctlUser(...args), unit = daemonUnit()): DaemonState {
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
		`配套守护进程 ${daemonUnit()} ${problems.join("、")}：按 plan.json 自动拉起/保活项目会话还不会工作。\n` +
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

export function audit(fields: Record<string, unknown>): void {
	try {
		fs.mkdirSync(autoRoot(), { recursive: true });
		fs.appendFileSync(path.join(autoRoot(), "audit.log"), `${JSON.stringify({ ts: new Date().toISOString(), ...fields })}\n`);
	} catch {
		/* 审计失败不影响会话 */
	}
}

export function writeState(state: AutoState): void {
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
	/**
	 * 投递时机（pi-mailbox `resolveDeliverAs`）：`"steer"`（默认，下一个窗口）/ `"followUp"`（等本轮收尾）。
	 * 只有「必须等这轮干完才算数」的类别（handoff）才写 `followUp`。
	 */
	deliverAs?: "steer" | "followUp";
};

/**
 * `~` / `~/x` 展开成 `<home>/x`（与 `bin/mailbox-send` 的 `os.path.expanduser` 同式；`~user` 不支持）。
 * 不展开的话 `PI_MAILBOX_DIR=~/mbox` 在 TS 侧会变成字面量目录 `<cwd>/~/mbox`，与读方算的路径不是一个地方。
 */
function expandHomeTilde(p: string): string {
	if (p === "~") return os.homedir();
	if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
	return p;
}

/**
 * 信箱根（本仓是写方，不 import pi-mailbox，保持单向依赖）。
 * 与 pi-mailbox:mailboxRoot 同式：`PI_MAILBOX_DIR` > 旧名 `PI_AUTO_MAILBOX_DIR` / `PI_WECHAT_MAILBOX`
 * > `<home>/.pi/agent/mailbox`；空串按未设。
 * 两个旧名只作只读别名 —— 写方历史上各设一个，漏认一个就会“设了没人读、消息落进没人看的目录”。
 */
export function mailboxRoot(env: NodeJS.ProcessEnv = process.env): string {
	const raw =
		env.PI_MAILBOX_DIR?.trim() ||
		env.PI_AUTO_MAILBOX_DIR?.trim() ||
		env.PI_WECHAT_MAILBOX?.trim() ||
		path.join(os.homedir(), ".pi", "agent", "mailbox");
	return expandHomeTilde(raw);
}

/** 通过 pi-mailbox 的文件协议递一条；真正注入由 mailbox 插件负责。 */
export function enqueueMailbox(text: string, opts: MailboxEnqueueOpts = {}): void {
	try {
		const inbox = path.join(mailboxRoot(), "inbox", String(process.pid));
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
			// 不写时由 pi-mailbox 按默认（steer = 下一个窗口）投；刻意不落 null，保持老写方载荷形状
			...(opts.deliverAs ? { deliverAs: opts.deliverAs } : {}),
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
	/** 迟到大久没被守护进程看到 ⇒ 不再回补，标成「错过」（once 同时 enabled=false，条目保留给人看）。 */
	missedAt?: string | null;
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

/** 与服务侧保持一致：PI_AUTO_PLAN_FILE > autoRoot()/plan.json（autoRoot = PI_AUTO_AGENT_STATE || <agentDir>/state/auto）。 */
export function planFile(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.PI_AUTO_PLAN_FILE?.trim();
	if (explicit) return explicit;
	const agentState = env.PI_AUTO_AGENT_STATE?.trim();
	if (agentState) return path.join(agentState, "plan.json");
	return path.join(autoRoot(), "plan.json");
}

/** plan.json 的当前契约版本。更高的版本只读（`updatePlan` 拒写）。 */
export const PLAN_VERSION = 2;

function emptyPlan(): PlanFile {
	return { version: PLAN_VERSION, today: { date: "", dir: "", prompt: "", hash: "", deliveredTo: [] }, projects: [], schedules: [] };
}

/** 原样读盘上的 plan.json（含未知顶层键） + 规整后的视图；读不到时 raw 为空。 */
function readPlanRaw(env: NodeJS.ProcessEnv): { raw: Record<string, unknown>; plan: PlanFile } {
	try {
		const raw = JSON.parse(fs.readFileSync(planFile(env), "utf8")) as unknown;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { raw: {}, plan: emptyPlan() };
		const obj = raw as Record<string, unknown>;
		const today = (obj.today && typeof obj.today === "object" ? obj.today : {}) as Partial<PlanFile["today"]>;
		return {
			raw: obj,
			plan: {
				// 版本按盘上的值原样保留（不静默降级）；缺字段按当前版本理解
				version: typeof obj.version === "number" ? obj.version : PLAN_VERSION,
				today: { date: "", dir: "", prompt: "", hash: "", deliveredTo: [], ...today },
				projects: Array.isArray(obj.projects) ? (obj.projects as PlanProject[]) : [],
				schedules: Array.isArray(obj.schedules) ? (obj.schedules as Schedule[]) : [],
			},
		};
	} catch {
		return { raw: {}, plan: emptyPlan() };
	}
}

export function readPlan(env: NodeJS.ProcessEnv = process.env): PlanFile {
	return readPlanRaw(env).plan;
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
		const { raw, plan } = readPlanRaw(env);
		if (plan.version > PLAN_VERSION) {
			// 未来的 plan.json 可能有本版本不认识的语义：降级重写会静默丢字段，所以拒写。
			throw new Error(
				`plan.json version=${plan.version} 高于本插件支持的 version=${PLAN_VERSION}，拒绝写入（${file} 未改动）。` +
					`请升级 pi-auto（npm i -g pi-auto-unattended@latest）后再改预约/今日补充。`,
			);
		}
		mutate(plan);
		plan.version = PLAN_VERSION;
		const tmp = `${file}.tmp-${process.pid}`;
		// 保留未知顶层键：只覆盖本版本认识的四个键（`{...raw, ...plan}` 而非重建对象）
		fs.writeFileSync(tmp, `${JSON.stringify({ ...raw, ...plan }, null, 2)}\n`);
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

export function newScheduleId(now = new Date()): string {
	return `sch-${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${crypto.randomBytes(3).toString("hex")}`;
}

export function resolveDir(input: string): string {
	const home = process.env.HOME?.trim() || os.homedir();
	const raw = input.trim();
	const expanded = raw === "~" ? home : raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
	return path.resolve(expanded);
}

/**
 * 预约的「迟到窗口」（分钟，与 lib.sh 的 PI_AUTO_SCHED_SLACK_MIN 同源）：到点后超过这么久才被守护
 * 进程看到，就不算这轮的任务，只记「错过」。没有它，recurring 会在晚上开机时立刻跑早上的任务，
 * once 错过的条目会在几天后突然炸出来（2026-12-05 实测「莫名其妙被唤起」）。
 */
export function scheduleSlackMin(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env.PI_AUTO_SCHED_SLACK_MIN ?? 90);
	return Number.isFinite(raw) && raw >= 0 ? raw : 90;
}

function describeSchedule(s: Schedule): string {
	const when = s.mode === "recurring" ? `每天 ${s.time ?? "?"}` : s.at;
	const state = s.missedAt ? "错过" : s.enabled ? "on" : "off";
	const prompt = s.prompt.replace(/\s+/g, " ").slice(0, 120);
	const missed = s.missedAt ? `\n      错过：${s.missedAt}（迟到超过 ${scheduleSlackMin()} 分钟，没回补；on 会重新起算）` : "";
	return `  ${s.id}  [${s.mode}/${state}]  ${when}  ${s.dir}${missed}\n      任务：${prompt}`;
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

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

