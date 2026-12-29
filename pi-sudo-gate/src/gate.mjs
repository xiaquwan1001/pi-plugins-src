/**
 * pi-sudo-gate —— hub sudo bridge 的插件侧替代实现（纯 Node 核心，零宿主依赖）。
 *
 * 取代 hub 侧 Unix socket bridge + `/v1/sessions/:id/bridge/:reqId`，改用 pi 通用扩展 UI：
 *   1) `ctx.ui.confirm(title, message)` 两步审批准入（先确认）；
 *   2) `ctx.ui.input(title, placeholder, opts)` 获取密码（尽量附带 masked/sensitive additive 标记；
 *      老宿主不认时按普通 input 视为待 hub `ui_request` additive 支持，README 已注明）。
 *
 * 安全口径（全部 fail-closed）：
 *   - 不建 Unix socket、不写日志/审计/事件 payload；密码只在本次调用内存里回传；
 *   - 传输门：TLS 或本机直连才放行，否则抛 `insecure_transport`（status=403），UI 都不弹；
 *   - 拒绝 / 取消 / 超时 / UI 不可用 / 密码为空 ⇒ 不执行命令；
 *   - 密码只经 stdin 传给 `sudo -S`，argv 永不含密码；stdout/stderr 结果按密码擦除。
 */

export const SUDO_GATE_API_VERSION = 1;
/** 两步审批的超时（毫秒，默认 5min，与旧 bridge 请求默认一致）。 */
export const DEFAULT_CONFIRM_TIMEOUT_MS = 300_000;
export const DEFAULT_INPUT_TIMEOUT_MS = 300_000;
/** 命令执行超时（毫秒；超时 kill，fail-closed 报错）。 */
export const DEFAULT_COMMAND_TIMEOUT_MS = 300_000;

/** 结构化错误：code 稳定、status 对齐 hub 口径（403 传输/拒绝，408 超时，500 其它）。 */
export class SudoGateError extends Error {
	/**
	 * @param {string} code
	 * @param {string} message
	 * @param {number} [status]
	 */
	constructor(code, message, status = 403) {
		super(message);
		this.name = "SudoGateError";
		this.code = code;
		this.status = status;
	}
}

/**
 * 用密码擦除文本中的明文（防 stdout/stderr 回显/错误消息泄漏）：
 * 只用字面量替换，不改写其它内容；secret 为空/非字符串原样返回。
 * @param {unknown} text
 * @param {string} secret
 * @returns {string}
 */
export function scrubSecret(text, secret) {
	const source = String(text ?? "");
	if (typeof secret !== "string" || secret === "") return source;
	return source.split(secret).join("[redacted]");
}

/**
 * 显式传入的传输来源（优先级：`url` > `origin` > `host`）；
 * `host` 允许带 scheme 或 scheme-less（scheme-less 按 `http://` 解析，只靠主机名判本机）。
 * @param {{url?:string, origin?:string, host?:string}} opts
 * @returns {string}
 */
function explicitTransportSource(opts) {
	for (const key of ["url", "origin"]) {
		const raw = opts?.[key];
		if (typeof raw === "string" && raw.trim()) return raw.trim();
	}
	const host = typeof opts?.host === "string" ? opts.host.trim() : "";
	if (!host) return "";
	return host.includes("://") ? host : `http://${host}`;
}

/**
 * 传输门判据（与 hub `bridgePasswordTransportAllowed` 同口径的插件侧版本）：
 * TLS（显式 `tls:true` / `https:` URL）或本机直连（显式 `local:true` / 回环 URL）或显式逃生阀；
 * 其余一律拒绝（fail-closed）。
 *
 * 传输信息优先取**显式传入**的 `url` / `origin` / `host`（扩展可从 `ctx` / options 给出）；
 * 环境变量仅作兼容回退（`PI_HUB_URL` 为旧 hub 场景保留）。两边都没有 ⇒ `unknown_transport`（拒绝）。
 *
 * @param {{tls?:boolean, local?:boolean, url?:string, origin?:string, host?:string,
 *   env?:NodeJS.ProcessEnv, allowPlaintext?:boolean}} [opts]
 * @returns {{allowed:boolean, reason:string}}
 */
export function isSecureTransport(opts = {}) {
	if (opts.tls === true) return { allowed: true, reason: "tls" };
	if (opts.local === true) return { allowed: true, reason: "local" };
	if (opts.allowPlaintext === true) return { allowed: true, reason: "allow_plaintext" };
	const env = opts.env ?? {};
	if (String(env.PI_SUDO_GATE_ALLOW_PLAINTEXT ?? "") === "1") return { allowed: true, reason: "allow_plaintext" };
	const urlText =
		explicitTransportSource(opts) ||
		(typeof env.PI_HUB_URL === "string" ? env.PI_HUB_URL.trim() : "");
	if (urlText) {
		let parsed;
		try {
			parsed = new URL(urlText);
		} catch {
			return { allowed: false, reason: "invalid_url" };
		}
		if (parsed.protocol === "https:") return { allowed: true, reason: "tls" };
		const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
		if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost")) {
			return { allowed: true, reason: "local" };
		}
		return { allowed: false, reason: "insecure_remote" };
	}
	return { allowed: false, reason: "unknown_transport" };
}

/**
 * 探测宿主是否**显式确认**支持 masked/sensitive 输入投影。
 *
 * 接受两种声明形状（与 Pi RPC `get_capabilities` / `client_capabilities` 的字段投影同形）：
 *   - `{ extensionUI: { input: { masked: true, sensitive: true } } }`
 *   - `{ input: { masked: true, sensitive: true } }` / `{ masked: true, sensitive: true }`
 * 只有两个字段都**严格**为 true 才算支持；缺字段、非布尔、只声明一个都按不支持（fail-closed）。
 * 不按标题/占位猜，也不因为传入 `masked:true` 就推断宿主认得它。
 *
 * @param {unknown} source
 * @returns {{supported:boolean, masked:boolean, sensitive:boolean}}
 */
export function resolveUiInputCapabilities(source) {
	const candidates = [];
	if (source && typeof source === "object") {
		const any = /** @type {any} */ (source);
		if (any.extensionUI && typeof any.extensionUI === "object") candidates.push(any.extensionUI.input);
		if (any.input && typeof any.input === "object") candidates.push(any.input);
		candidates.push(any);
	}
	for (const candidate of candidates) {
		if (!candidate || typeof candidate !== "object") continue;
		const masked = /** @type {any} */ (candidate).masked === true;
		const sensitive = /** @type {any} */ (candidate).sensitive === true;
		if (masked || sensitive) return { supported: masked && sensitive, masked, sensitive };
	}
	return { supported: false, masked: false, sensitive: false };
}

/**
 * 优先读当前 UI 的实时能力。仅未提供该接口时才采用调用方的显式声明，
 * 防止确认过程中客户端撤销能力，旧快照仍让密码框出现。
 * @param {{uiCapabilities?:unknown, capabilities?:unknown, ui?:any}} input
 */
export function resolveSensitiveInputCapability(input = {}) {
	const ui = input?.ui;
	const source = ui && "capabilities" in ui ? ui.capabilities : input?.uiCapabilities ?? input?.capabilities;
	return resolveUiInputCapabilities(source);
}

function assertSensitiveInput(input) {
	if (!resolveSensitiveInputCapability(input).supported) {
		throw new SudoGateError(
			"sensitive_input_unsupported",
			"宿主未确认支持 masked/sensitive 输入投影，拒绝收集 sudo 密码（fail-closed）",
			403,
		);
	}
}

/**
 * 输入对话框选项投影：保留 masked/sensitive 两个敏感字段，不因宿主能力差异被裁剪。
 * @param {Record<string, unknown>} base
 * @returns {Record<string, unknown>}
 */
export function projectSensitiveInputOptions(base = {}) {
	return { ...base, masked: true, sensitive: true };
}

/**
 * 传输门断言：不满足即抛 `insecure_transport`（status 403），在任何 UI 交互/命令执行前 fail-closed。
 * @param {Parameters<typeof isSecureTransport>[0]} [opts]
 */
export function assertSecureTransport(opts = {}) {
	const verdict = isSecureTransport(opts);
	if (!verdict.allowed) {
		throw new SudoGateError("insecure_transport", "sudo 密码/审批要求 TLS 或本机直连（fail-closed）", 403);
	}
	return verdict;
}

/** 可注入定时器的超时包装：超时 reject `timed_out`（408），并触发 abort 让宿主对话框关闭。 */
function withTimeout(promise, timeoutMs, code, label, controller) {
	if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) return Promise.resolve(promise);
	return new Promise((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			try {
				controller?.abort?.();
			} catch {
				// abort 失败不影响 fail-closed 结算
			}
			reject(new SudoGateError(code, `${label} timed out after ${timeoutMs}ms`, 408));
		}, timeoutMs);
		try {
			timer.unref?.();
		} catch {
			// 某些运行时无 unref：保持计时器
		}
		Promise.resolve(promise).then(
			(value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/**
 * 两步审批：确认 → 取密码。任何一步拒绝/取消/超时都抛错（fail-closed，不返回密码）。
 * 返回值里的 `password` 只活在该对象内存中；本函数不写日志/磁盘/审计。
 * @param {{
 *   ui?: {confirm?:Function, input?:Function, capabilities?:unknown},
 *   command: string,
 *   args?: string[],
 *   reason?: string,
 *   timeoutMs?: number,
 *   confirmTimeoutMs?: number,
 *   inputTimeoutMs?: number,
 *   transport?: Parameters<typeof isSecureTransport>[0],
 * }} input
 * @returns {Promise<{ok:true, password:string, command:string, steps:string[]}>}
 */
export async function approveSudo(input) {
	const opts = input ?? {};
	// 传输门先判：不安全直接 403，连 UI 都不弹（防远端明文诱导输入）。
	assertSecureTransport(opts.transport ?? { env: process.env });
	const ui = opts.ui;
	if (!ui || typeof ui.confirm !== "function" || typeof ui.input !== "function") {
		throw new SudoGateError("ui_unavailable", "当前会话没有可用的 confirm/input UI，无法审批 sudo（fail-closed）", 403);
	}
	const command = typeof opts.command === "string" ? opts.command : "";
	if (!command.trim()) throw new SudoGateError("invalid_command", "sudo 命令不能为空", 400);
	// 敏感输入能力确认：宿主没有显式声明同时在 input 上保留 masked 与 sensitive 时，
	// 绝不弹密码框（老宿主会忽略未知字段并按明文收集）。失败在任何 UI 之前。
	assertSensitiveInput(opts);
	const reason = typeof opts.reason === "string" ? opts.reason : "";
	const confirmTimeout = Number.isFinite(opts.confirmTimeoutMs)
		? opts.confirmTimeoutMs
		: Number.isFinite(opts.timeoutMs)
			? opts.timeoutMs
			: DEFAULT_CONFIRM_TIMEOUT_MS;
	const inputTimeout = Number.isFinite(opts.inputTimeoutMs)
		? opts.inputTimeoutMs
		: Number.isFinite(opts.timeoutMs)
			? opts.timeoutMs
			: DEFAULT_INPUT_TIMEOUT_MS;

	const step1Controller = new AbortController();
	const confirmTitle = "确认执行 sudo 命令";
	const argv = [command, ...(Array.isArray(opts.args) ? opts.args.map(String) : [])];
	const confirmMessage = `将要以 sudo 执行（argv）：\n${JSON.stringify(argv)}${reason ? `\n理由：${reason}` : ""}\n\n确认后才进入密码输入；拒绝或超时不会执行。`;
	let confirmed;
	try {
		confirmed = await withTimeout(
			ui.confirm(confirmTitle, confirmMessage, {
				timeout: confirmTimeout,
				signal: step1Controller.signal,
				blockedKind: "permission",
			}),
			confirmTimeout,
			"confirm_timeout",
			"sudo confirm",
			step1Controller,
		);
	} catch (error) {
		if (error instanceof SudoGateError) throw error;
		throw new SudoGateError("confirm_failed", "sudo 确认失败（fail-closed）", 403);
	}
	if (confirmed !== true) {
		throw new SudoGateError("denied", "用户拒绝或取消了 sudo 审批（未执行）", 403);
	}

	assertSensitiveInput(opts);
	const step2Controller = new AbortController();
	const inputTitle = `输入 sudo 密码（${command.length > 80 ? `${command.slice(0, 80)}…` : command}）`;
	const placeholder = "密码只用于本次执行，不写日志/事件/磁盘";
	let password;
	try {
		password = await withTimeout(
			ui.input(
				inputTitle,
				placeholder,
				projectSensitiveInputOptions({
					timeout: inputTimeout,
					signal: step2Controller.signal,
					blockedKind: "auth",
				}),
			),
			inputTimeout,
			"input_timeout",
			"sudo password input",
			step2Controller,
		);
	} catch (error) {
		if (error instanceof SudoGateError) throw error;
		throw new SudoGateError("input_failed", "sudo 密码输入失败（fail-closed）", 403);
	}
	if (typeof password !== "string" || password === "") {
		throw new SudoGateError("password_cancelled", "密码输入取消或为空（未执行）", 403);
	}
	return { ok: true, password, command, steps: ["confirm", "input"] };
}

/**
 * 默认 sudo 执行器：argv 方式 `sudo -S ...`，密码只写 stdin，超时 kill，输出按密码擦除。
 * @param {{command:string, args?:string[], password:string, timeoutMs?:number, spawnImpl?:Function}} input
 * @returns {Promise<{code:number|null, signal:string|null, stdout:string, stderr:string, timedOut:boolean}>}
 */
export async function defaultExecSudo(input) {
	const { spawn } = await import("node:child_process");
	const spawnImpl = input.spawnImpl ?? spawn;
	const timeoutMs = Number.isFinite(input.timeoutMs) ? input.timeoutMs : DEFAULT_COMMAND_TIMEOUT_MS;
	const args = ["-S", "--", input.command, ...(Array.isArray(input.args) ? input.args : [])];
	return await new Promise((resolve, reject) => {
		let child;
		try {
			child = spawnImpl("sudo", args, { stdio: ["pipe", "pipe", "pipe"] });
		} catch {
			reject(new SudoGateError("exec_spawn_failed", "无法启动 sudo（fail-closed）", 500));
			return;
		}
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let settled = false;
		const timer =
			timeoutMs > 0
				? setTimeout(() => {
						timedOut = true;
						try {
							child.kill?.("SIGKILL");
						} catch {
							// kill 失败仍按超时结算
						}
					}, timeoutMs)
				: null;
		try {
			timer?.unref?.();
		} catch {
			// 忽略
		}
		child.stdout?.on?.("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr?.on?.("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on?.("error", () => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			reject(new SudoGateError("exec_failed", "sudo 执行失败（fail-closed）", 500));
		});
		child.on?.("close", (code, signal) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve({
				code,
				signal: signal ?? null,
				stdout: scrubSecret(stdout, input.password),
				stderr: scrubSecret(stderr, input.password),
				timedOut,
			});
		});
		try {
			child.stdin?.write?.(`${input.password}\n`);
			child.stdin?.end?.();
		} catch {
			// stdin 写失败由 close/error 结算
		}
	});
}

/**
 * 完整 sudo 门：审批（confirm + input）→ 执行。任一步失败/超时/取消都不执行命令。
 * 密码不会出现在返回值（除内存凭据对象内部短暂持有）或错误消息里；输出会被 scrub。
 * @param {{
 *   ui?: {confirm?:Function, input?:Function},
 *   command: string,
 *   args?: string[],
 *   reason?: string,
 *   transport?: Parameters<typeof isSecureTransport>[0],
 *   timeoutMs?: number,
 *   confirmTimeoutMs?: number,
 *   inputTimeoutMs?: number,
 *   execTimeoutMs?: number,
 *   execImpl?: (input:{command:string,args:string[],password:string,timeoutMs:number}) => Promise<any>,
 * }} input
 * @returns {Promise<{ok:true, executed:true, code:number|null, signal:string|null, stdout:string, stderr:string, timedOut:boolean, steps:string[]}>}
 */
export async function runSudo(input) {
	const opts = input ?? {};
	const args = Array.isArray(opts.args) ? opts.args.map(String) : [];
	const approval = await approveSudo({ ...opts, args });
	const command = approval.command;
	const password = approval.password;
	if (!password) throw new SudoGateError("password_cancelled", "密码为空（未执行）", 403);
	const timeoutMs = Number.isFinite(opts.execTimeoutMs)
		? opts.execTimeoutMs
		: Number.isFinite(opts.timeoutMs)
			? opts.timeoutMs
			: DEFAULT_COMMAND_TIMEOUT_MS;
	const execImpl = opts.execImpl ?? defaultExecSudo;
	let raw;
	try {
		raw = await execImpl({ command, args, password, timeoutMs });
	} catch (error) {
		if (error instanceof SudoGateError) throw error;
		throw new SudoGateError("exec_failed", "sudo 执行失败（fail-closed）", 500);
	}
	const result = raw && typeof raw === "object" ? raw : {};
	if (result.timedOut === true) {
		throw new SudoGateError("exec_timeout", `sudo 执行超时（${timeoutMs}ms，已终止）`, 408);
	}
	return {
		ok: true,
		executed: true,
		code: Number.isFinite(result.code) ? result.code : null,
		signal: typeof result.signal === "string" ? result.signal : null,
		stdout: scrubSecret(result.stdout ?? "", password),
		stderr: scrubSecret(result.stderr ?? "", password),
		timedOut: false,
		steps: approval.steps,
	};
}

/** 工厂：绑定固定 transport/execImpl 的门对象（扩展与测试共用）。 */
export function createSudoGate(defaults = {}) {
	return {
		approve(input = {}) {
			return approveSudo({ ...defaults, ...input });
		},
		run(input = {}) {
			return runSudo({ ...defaults, ...input });
		},
	};
}
