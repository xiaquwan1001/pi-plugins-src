/**
 * 配置与守护进程体检：首装写 `config.json`（auto 默认开）、`pi-auto.service` 三态探针与首访提醒，
 * 以及「上游/工具错误结束后轻推几次、aborted 推不推」这套 env 可调策略。
 *
 * 只读 env + `systemctl --user`；不 import 宿主 pi API，配置路径一律经 paths.autoRoot()。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { autoRoot, isBootSession } from "./paths.ts";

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
