// boot/run.mjs —— `taskboard boot` CLI 执行体（装配配置/名单/闸门/判定/hub/状态）。
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

import { parseDurationMs } from "pi-plugin-kit";
import { HUB_PATHS, hubConfigDir } from "pi-hub-client";

import { expandHome } from "../paths.mjs";
import { BOOT_ALIASES_FILE, BOOT_LIST_FILE, parseAliases, parseBootList } from "../boot-list.mjs";
import { BOOT_EXIT_CONFIG, bootBriefUsable, defaultBootConfigPath, defaultBootStatePath, mergeBootSessions, normalizeBootSession, normalizeWorkspacePath, readBootFile, realpathSafe } from "./config.mjs";
import { awaitDesktopGate, bootTimeMs, executeBoot, isDesktopActive, planBootSessions } from "./decide.mjs";
import { hubRequest, resolveHubEndpoint, resolveMaxLive } from "./hub.mjs";
import { BOOT_STATE_FILE, localDateKey, localDayStartMs, readBootLedger, recordKickoff, writeBootState } from "./ledger.mjs";
import { BOOT_TICKS, BootConfigError, bootStateKey, bootTickOf, describeDuration, parseAtLocal } from "./schedule.mjs";
import { validateBootSources } from "./validate.mjs";

export const BOOT_OPEN_TIMEOUT_MS = 60_000;
// ---------- 执行器（CLI 主体） ----------

export function bootUsage() {
	return [
		"taskboard boot [--tick boot|schedule|all] [--dry-run|--validate] [--json]",
		"               [--config FILE] [--state FILE] [--wait-ready 60s] [--desktop-grace 5m] [--port N]",
		"  开机/预约按 boot-sessions.json 白名单拉起会话（默认配置 ~/.config/pi-hub/boot-sessions.json）",
		"  --tick boot      只跑无 at/every 条目（带桌面闸门）",
		"  --tick schedule  只跑有 at/every 条目（不过桌面闸门）",
		"  --tick all       都跑（默认）",
		"  --dry-run        只判定并打印将拉起的会话，不建会话、不写状态",
		"  --validate       只校验名单/别名（纯解析：不读配置、不触网、不写状态；坏名单退 2）",
		"  --json           stdout 只输出一个 JSON（warn 走 stderr）",
		"  --list-file F    名单文件（默认与 boot-sessions.json 同目录的 boot-list.txt；PI_TASKBOARD_BOOT_LIST 可覆盖）",
		"  --aliases-file F 别名表（默认同目录 boot-aliases.tsv；PI_TASKBOARD_BOOT_ALIASES 可覆盖）",
		"  --no-list        不读名单（只用 boot-sessions.json）",
	].join("\n");
}

function apiError(data, status) {
	const err = new Error(data?.error?.message ?? `HTTP ${status}`);
	err.code = data?.error?.code ?? null;
	return err;
}

/** 名单/别名文件路径：显式参数 > env > 与配置同目录的默认名；`--no-list` 时名单为空。 */
function resolveListPaths({ listFile, aliasesFile, noList, env, configDirPath }) {
	const listFlag = listFile === null || listFile === undefined || listFile === "" ? null : String(listFile);
	const listDisabled = noList === true;
	const listEnv = env?.PI_TASKBOARD_BOOT_LIST?.trim() || null;
	const listPath = listDisabled
		? null
		: listFlag
			? path.resolve(expandHome(listFlag, env))
			: listEnv
				? path.resolve(expandHome(listEnv, env))
				: path.join(configDirPath, BOOT_LIST_FILE);
	const aliasesFlag = aliasesFile === null || aliasesFile === undefined || aliasesFile === "" ? null : String(aliasesFile);
	const aliasesEnv = env?.PI_TASKBOARD_BOOT_ALIASES?.trim() || null;
	const aliasesPath = aliasesFlag
		? path.resolve(expandHome(aliasesFlag, env))
		: aliasesEnv
			? path.resolve(expandHome(aliasesEnv, env))
			: path.join(configDirPath, BOOT_ALIASES_FILE);
	return { listPath, aliasesPath, listDisabled };
}

/**
 * 读别名表 + 名单（运行期叠加，不写回 boot-sessions.json）。
 * 返回 `{ok:false, errors}` 时调用方按配置错误退出；`warn` 只在解析成功后收到重复行告警。
 */
function readListSources({ listPath, aliasesPath, listDisabled, env, now, cfg, realpath, warn }) {
	const initialInfo = { file: listPath, missing: true, disabled: listDisabled, aliasesFile: aliasesPath, aliases: 0, errors: [], warnings: [] };
	if (!listPath) return { ok: true, listInfo: initialInfo, listSessions: [] };
	let aliasMap = new Map();
	let aliasesText = null;
	try {
		aliasesText = fs.readFileSync(aliasesPath, "utf8");
	} catch (e) {
		if (e?.code !== "ENOENT") {
			return { ok: false, errors: [`taskboard boot: 读不了别名表 ${aliasesPath}：${e?.code ?? e?.message ?? e}`] };
		}
	}
	if (aliasesText !== null) {
		const parsedAliases = parseAliases(aliasesText);
		if (parsedAliases.errors.length) {
			return { ok: false, errors: parsedAliases.errors.map((e) => `taskboard boot: ${BOOT_ALIASES_FILE} line ${e.line}: ${e.message}`) };
		}
		aliasMap = parsedAliases.map;
	}
	let listText = null;
	try {
		listText = fs.readFileSync(listPath, "utf8");
	} catch (e) {
		if (e?.code !== "ENOENT") {
			return { ok: false, errors: [`taskboard boot: 读不了名单 ${listPath}：${e?.code ?? e?.message ?? e}`] };
		}
	}
	if (listText === null) return { ok: true, listInfo: initialInfo, listSessions: [] };
	const parsedList = parseBootList(listText, {
		aliases: aliasMap,
		nowMs: now(),
		homeDir: expandHome("~", env),
		parseAt: parseAtLocal,
	});
	if (parsedList.errors.length) {
		return { ok: false, errors: parsedList.errors.map((e) => `taskboard boot: ${BOOT_LIST_FILE} line ${e.line}: ${e.message}`) };
	}
	for (const w of parsedList.warnings) warn(`BOOT warn list_duplicate line=${w.line} alias=${w.alias ?? "-"} ${w.message}`);
	const listSessions = parsedList.sessions.map((item, index) => normalizeBootSession(item, index, cfg.limits));
	return {
		ok: true,
		listInfo: { file: listPath, missing: false, disabled: false, aliasesFile: aliasesPath, aliases: aliasMap.size, errors: [], warnings: parsedList.warnings },
		listSessions,
	};
}

/** hub live 集合 + 工作区 inactive/最近活动快照；没有待判定会话时不发请求（空转零请求）。 */
async function readHubSnapshot({ endpoint, fetchImpl, sessions, warn, realpath }) {
	let live = [];
	let skipAllReason = null;
	const inactive = new Set();
	const latestActivity = new Map();
	if (sessions.length === 0) return { live, skipAllReason, inactive, latestActivity };
	try {
		const res = await hubRequest({ endpoint, fetchImpl, method: "GET", apiPath: `${HUB_PATHS.sessions}?live=1`, timeoutMs: 5000 });
		if (!res.ok) skipAllReason = "hub_unreachable";
		else if (res.data?.live !== true) skipAllReason = "hub_too_old";
		else if (Array.isArray(res.data?.sessions)) live = res.data.sessions;
	} catch {
		skipAllReason = "hub_unreachable";
	}
	try {
		const res = await hubRequest({ endpoint, fetchImpl, method: "GET", apiPath: `${HUB_PATHS.workspaces}?limit=2000`, timeoutMs: 5000 });
		if (!res.ok) {
			warn(`BOOT warn workspaces_unreadable status=${res.status}（inactive 标记与最近活动按空集合处理）`);
		} else if (Array.isArray(res.data?.workspaces)) {
			for (const row of res.data.workspaces) {
				const normalized = normalizeWorkspacePath(row?.path);
				if (!normalized) continue;
				if (row?.inactive === true) inactive.add(normalized);
				const ms = row?.lastUsedAt ? Date.parse(row.lastUsedAt) : Number.NaN;
				if (Number.isFinite(ms)) {
					const key = realpath(normalized);
					const prev = latestActivity.get(key);
					if (prev === undefined || ms > prev) latestActivity.set(key, ms);
				}
			}
		}
	} catch {
		warn("BOOT warn workspaces_unreachable（inactive 标记与最近活动按空集合处理）");
	}
	return { live, skipAllReason, inactive, latestActivity };
}

/** 成本读数：仅当有条目配了 costPerDayUsd 才调 /v1/usage。 */
async function readUsageCosts({ endpoint, fetchImpl, sessions, now, warn }) {
	const needsCost = sessions.some((item) => item.limits?.costPerDayUsd != null);
	let costByCwd = new Map();
	let costInfo = null;
	if (!needsCost) return { costByCwd, costInfo };
	const sinceMs = localDayStartMs(new Date(now()));
	const sinceIso = new Date(sinceMs).toISOString();
	try {
		const res = await hubRequest({
			endpoint,
			fetchImpl,
			method: "GET",
			apiPath: `${HUB_PATHS.usage}?since=${encodeURIComponent(sinceIso)}`,
			timeoutMs: 5000,
		});
		if (!res.ok) {
			warn(`BOOT warn usage_unavailable status=${res.status}（成本按无读数处理，不拦）`);
		} else if (!res.data || typeof res.data !== "object" || typeof res.data.byCwd !== "object" || res.data.byCwd === null) {
			warn("BOOT warn usage_unavailable bad_response（成本按无读数处理，不拦）");
		} else {
			const map = new Map();
			for (const [key, value] of Object.entries(res.data.byCwd)) {
				const usd = Number(value);
				if (key && Number.isFinite(usd)) map.set(key, usd);
			}
			costByCwd = map;
			costInfo = {
				costUsd: Number.isFinite(Number(res.data.costUsd)) ? Number(res.data.costUsd) : null,
				sessions: Number.isFinite(Number(res.data.sessions)) ? Number(res.data.sessions) : null,
				unreadable: Number.isFinite(Number(res.data.unreadable)) ? Number(res.data.unreadable) : null,
			};
		}
	} catch {
		warn("BOOT warn usage_unreachable（成本按无读数处理，不拦）");
	}
	return { costByCwd, costInfo };
}

/** `--wait-ready`：轮询 /v1/health 直到就绪或超时；超时仍继续（返回是否超时供调用方落一行 stderr）。 */
async function waitForHubReady({ endpoint, fetchImpl, waitMs, now, sleep }) {
	const deadline = now() + waitMs;
	for (;;) {
		let healthy = false;
		try {
			const health = await hubRequest({ endpoint, fetchImpl, method: "GET", apiPath: HUB_PATHS.health, timeoutMs: 1500 });
			healthy = health.ok && health.data?.ok === true;
		} catch {
			healthy = false;
		}
		if (healthy) return false;
		if (now() >= deadline) return true;
		await sleep(500);
	}
}

/** 只传 {cwd,name?,model?,boot:true} 建会话；兼容告警走 warn。 */
async function openBootSession({ endpoint, fetchImpl, warn, cwd, name, model }) {
	const res = await hubRequest({
		endpoint,
		fetchImpl,
		method: "POST",
		apiPath: HUB_PATHS.sessions,
		body: {
			cwd,
			...(name ? { name } : {}),
			...(model ? { model } : {}),
			// 单通道注入：所有条目一律带 boot:true（首轮由 pi-auto boot-brief 注入，不再发 prompt）。
			boot: true,
		},
		timeoutMs: BOOT_OPEN_TIMEOUT_MS,
	});
	if (!res.ok) throw apiError(res.data, res.status);
	if (res.data?.boot === undefined) {
		warn("BOOT warn boot_env=unsupported（hub 未回显 boot；升级 hub 后开机简报才会注入）");
	} else if (res.data.boot !== true) {
		warn(`BOOT warn boot_env=attached cwd=${cwd}（会话被别的 pi 持有，不 spawn，简报不会注入）`);
	}
	return res.data?.session ?? null;
}

/** 去重状态：只在真的 BOOT ok 后写（dry-run / skip 不写）。 */
function persistBootKickoffs({ dryRun, opened, lastRun, ledger, sessions, stateFile, now, warn }) {
	if (dryRun || !opened.length) return;
	const runs = new Map(lastRun);
	const stamp = now();
	let days = ledger.days;
	for (const entry of opened) {
		runs.set(bootStateKey(sessions[entry.index] ?? {}, entry.realCwd), stamp);
		days = recordKickoff(days, entry.realCwd, new Date(stamp));
	}
	try {
		writeBootState(stateFile, runs, { days });
	} catch (e) {
		warn(`BOOT warn state_write_failed file=${stateFile} err=${e?.code ?? e?.message ?? e}`);
	}
}

/** `--json` 输出汇总（字段与形状冻结）。 */
function buildBootSummary({ cfg, configWarnings, dryRun, listInfo, sessions, gate, plan, tally, costInfo, costByCwd, opened, skipped, now }) {
	return {
		file: cfg.file,
		missing: Boolean(cfg.missing),
		dryRun,
		warnings: configWarnings,
		list: listInfo,
		sessionsTotal: sessions.length,
		gate: gate ? { skipped: false, waitedMs: gate.waitedMs, polls: gate.polls } : null,
		liveBefore: plan.liveBefore,
		willOpen: plan.willOpen,
		liveAfter: plan.liveAfter,
		quota: {
			date: localDateKey(new Date(now())),
			kickoffsToday: Object.fromEntries([...tally.entries()].sort()),
			costTodayUsd: costInfo ? Object.fromEntries([...costByCwd.entries()].sort()) : null,
			scanned: costInfo,
		},
		opened,
		skipped,
	};
}

/**
 * `taskboard boot` 执行体。返回 `{code, stdout, stderr}`（与 cli.mjs 的返回形状一致）。
 * 所有外部依赖（fetch/时钟/sleep/桌面探针/进程统计）都可注入，单测不联网、不 sleep。
 */
export async function runBoot({
	tick = "all",
	dryRun = false,
	validate = false,
	json = false,
	config = null,
	state = null,
	waitReady = null,
	desktopGrace = null,
	port = null,
	listFile = null,
	aliasesFile = null,
	noList = false,
	env = process.env,
	fetchImpl = fetch,
	now = Date.now,
	sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	probeDesktop = null,
	readProcStat = null,
	execFileImpl = null,
	existsDir = (p) => fs.existsSync(p),
	realpath = realpathSafe,
	maxLive = null,
} = {}) {
	let out = "";
	let err = "";
	const appendOut = (line) => {
		out += `${line}\n`;
	};
	const appendErr = (line) => {
		err += `${line}\n`;
	};
	const emit = (line) => {
		if (!json) appendOut(line);
	};
	const warn = (line) => {
		if (json) appendErr(line);
		else appendOut(line);
	};
	const finish = (code) => ({ code, stdout: out, stderr: err });

	const tickValue = String(tick ?? "all").trim();
	if (!BOOT_TICKS.includes(tickValue)) {
		appendErr(`--tick 只支持 ${BOOT_TICKS.join(" | ")}（收到 ${tickValue || "空"}）`);
		return finish(BOOT_EXIT_CONFIG);
	}

	const configFlag = config === null || config === undefined || config === "" ? null : String(config);
	const configFile = configFlag ? path.resolve(expandHome(configFlag, env)) : defaultBootConfigPath(env);
	if (validate) {
		const { listPath, aliasesPath, listDisabled } = resolveListPaths({ listFile, aliasesFile, noList, env, configDirPath: path.dirname(configFile) });
		const result = validateBootSources({ listPath, aliasesPath, listDisabled, env, now });
		if (json) {
			appendOut(JSON.stringify(result, null, 2));
		} else {
			for (const e of result.errors) appendErr(`BOOT error file=${e.file} line=${e.line ?? "-"}: ${e.message}`);
			for (const w of result.warnings) warn(`BOOT warn file=${w.file} line=${w.line ?? "-"} ${w.message}`);
			emit(`BOOT validate ok=${result.ok} sessions=${result.sessions.length} errors=${result.errors.length} warnings=${result.warnings.length}`);
		}
		return finish(result.ok ? 0 : BOOT_EXIT_CONFIG);
	}
	let cfg;
	try {
		cfg = readBootFile(configFile);
	} catch (e) {
		if (e instanceof BootConfigError) {
			appendErr(`taskboard boot: ${e.message}`);
			return finish(BOOT_EXIT_CONFIG);
		}
		throw e;
	}
	const configWarnings = Array.isArray(cfg.warnings) ? cfg.warnings : [];
	for (const w of configWarnings) {
		warn(`BOOT warn ${w.code} cwd=${w.cwd} index=${w.index} field=${w.field} ${w.message}`);
	}

	// ---- 名单（boot-list.txt + boot-aliases.tsv）：运行期叠加，不写回 boot-sessions.json ----
	const { listPath, aliasesPath, listDisabled } = resolveListPaths({ listFile, aliasesFile, noList, env, configDirPath: path.dirname(configFile) });
	const listSources = readListSources({ listPath, aliasesPath, listDisabled, env, now, cfg, realpath, warn });
	if (!listSources.ok) {
		for (const line of listSources.errors) appendErr(line);
		return finish(BOOT_EXIT_CONFIG);
	}
	const { listInfo, listSessions } = listSources;
	const sessions = mergeBootSessions(cfg.sessions, listSessions, { realpath });

	// ---- 图形桌面闸门（只对 boot tick 生效） ----
	let gate = null;
	const graceRaw = desktopGrace === null || desktopGrace === undefined || desktopGrace === "" ? null : String(desktopGrace);
	if (graceRaw !== null) {
		const graceMs = parseDurationMs(graceRaw);
		if (graceMs === null) {
			appendErr("--desktop-grace 格式：5m / 90s");
			return finish(BOOT_EXIT_CONFIG);
		}
		if (tickValue !== "boot") {
			warn(`BOOT warn desktop_gate=ignored tick=${tickValue}`);
		} else if (dryRun) {
			emit(`BOOT dry-run desktop_gate=bypassed grace=${describeDuration(graceMs)}`);
		} else {
			const bt = readProcStat ? bootTimeMs({ readFile: readProcStat, nowMs: now() }) : bootTimeMs({ nowMs: now() });
			if (!bt.ok) warn("BOOT warn desktop_gate=no_btime（读不到 /proc/stat btime，grace 从此刻起算）");
			const probe = probeDesktop ?? (() => isDesktopActive({ execFileImpl: execFileImpl ?? execFile }));
			gate = await awaitDesktopGate({ graceMs, bootMs: bt.bootMs, probe, now, sleep, log: emit });
			if (gate.skipped) {
				const skipped = sessions
					.map((item, index) => ({ item, index }))
					.filter(({ item }) => bootTickOf(item) === "boot")
					.map(({ item, index }) => ({
						index,
						cwd: item.cwd,
						realCwd: realpath(item.cwd),
						name: item.name,
						model: item.model,
						prompt: item.prompt,
						action: "skip",
						reason: "desktop_present",
					}));
				for (const entry of skipped) emit(`BOOT skip cwd=${entry.realCwd} reason=desktop_present`);
				if (json) {
					appendOut(
						JSON.stringify(
							{
								file: cfg.file,
								missing: Boolean(cfg.missing),
								dryRun,
								warnings: configWarnings,
								gate: { skipped: true, waitedMs: gate.waitedMs, polls: gate.polls },
								opened: [],
								skipped,
							},
							null,
							2,
						),
					);
				}
				return finish(0);
			}
		}
	}

	const endpoint = resolveHubEndpoint({ env, port });
	const hubCfgDir = hubConfigDir(env);
	const stateFile = state !== null && state !== undefined && String(state).trim() !== ""
		? path.resolve(expandHome(String(state), env))
		: configFlag
			? path.join(path.dirname(configFile), BOOT_STATE_FILE)
			: defaultBootStatePath(env);

	// ---- --wait-ready：轮询 /v1/health 到超时 ----
	const waitRaw = waitReady === null || waitReady === undefined || waitReady === "" ? null : String(waitReady);
	if (waitRaw !== null) {
		const waitMs = parseDurationMs(waitRaw);
		if (waitMs === null) {
			appendErr("--wait-ready 格式：60s / 2m");
			return finish(BOOT_EXIT_CONFIG);
		}
		if (await waitForHubReady({ endpoint, fetchImpl, waitMs, now, sleep })) {
			appendErr(`taskboard boot: hub 在 ${describeDuration(waitMs)} 内没有就绪（端口 ${endpoint?.port ?? "?"}）`);
		}
	}

	// ---- live 集合（必须校验 data.live === true）+ 工作区快照 ----
	const { live, skipAllReason, inactive, latestActivity } = await readHubSnapshot({ endpoint, fetchImpl, sessions, warn, realpath });

	const ledger = readBootLedger(stateFile);
	const lastRun = ledger.runs;
	if (!ledger.ok && !ledger.missing && Boolean(sessions.length)) {
		warn(`BOOT warn state_unreadable file=${stateFile} version=${ledger.version ?? "none"}（今日 kickoff 计数按 0 起算）`);
	}
	const tally = new Map();
	for (const [cwd, entry] of Object.entries(ledger.days[localDateKey(new Date(now()))] ?? {})) {
		tally.set(cwd, Number(entry?.kickoffs) || 0);
	}

	// ---- 成本读数（仅当有条目配了 costPerDayUsd 才调 /v1/usage） ----
	const { costByCwd, costInfo } = await readUsageCosts({ endpoint, fetchImpl, sessions, now, warn });

	const effectiveMaxLive = maxLive !== null && maxLive !== undefined ? Number(maxLive) || 0 : resolveMaxLive({ env, configDir: hubCfgDir });
	const plan = planBootSessions({
		sessions,
		live,
		maxLive: effectiveMaxLive,
		latestActivity,
		tick: tickValue,
		lastRun,
		kickoffs: tally,
		costByCwd,
		inactive,
		nowMs: now(),
		existsDir,
		realpath,
	});

	let opened = [];
	let skipped = [];
	for (const decision of plan.decisions) {
		if (decision.action === "open" && !bootBriefUsable(decision.cwd)) {
			warn(`BOOT warn no-brief cwd=${decision.realCwd}（缺可用的 .pi/boot/pointers 与 INBOX.md：拉起的会话无首轮简报）`);
		}
	}
	if (skipAllReason) {
		for (const decision of plan.decisions) {
			const entry = { ...decision, action: "skip", reason: skipAllReason };
			skipped.push(entry);
			emit(`BOOT skip cwd=${entry.realCwd} reason=${skipAllReason}`);
		}
	} else {
		const result = await executeBoot({
			decisions: plan.decisions,
			dryRun,
			log: (line) => (String(line).startsWith("BOOT warn") ? warn(line) : emit(line)),
			openSession: (args) => openBootSession({ endpoint, fetchImpl, warn, ...args }),
		});
		opened = result.opened;
		skipped = result.skipped;
	}

	// 配额判定读数单独一行（journal 对账）
	for (const entry of skipped) {
		if (entry.reason !== "quota_kickoffs" && entry.reason !== "quota_cost") continue;
		const q = entry.quota ?? {};
		const limit = q.limit ?? {};
		const cost = q.costTodayUsd == null ? "-" : `$${q.costTodayUsd.toFixed(3)}`;
		const costLimit = limit.costPerDayUsd == null ? "-" : `$${limit.costPerDayUsd.toFixed(2)}`;
		emit(
			`BOOT quota cwd=${entry.realCwd} reason=${entry.reason} kickoffs=${q.kickoffsToday ?? 0}/${limit.kickoffsPerDay ?? "-"} cost=${cost}/${costLimit}`,
		);
	}

	// 去重状态：只在真的 BOOT ok 后写（dry-run / skip 不写）；prompt 已废弃，无 prompt 失败分支。
	persistBootKickoffs({ dryRun, opened, lastRun, ledger, sessions, stateFile, now, warn });

	if (json) {
		appendOut(
			JSON.stringify(
				buildBootSummary({ cfg, configWarnings, dryRun, listInfo, sessions, gate, plan, tally, costInfo, costByCwd, opened, skipped, now }),
				null,
				2,
			),
		);
	}
	return finish(0);
}
