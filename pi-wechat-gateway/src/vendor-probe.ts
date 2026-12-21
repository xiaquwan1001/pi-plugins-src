/**
 * 启动探针：内嵌的微信协议层（`src/vendor/openclaw-weixin/`）是不是还是本版本假设的那套接口。
 *
 * vendor 目录是上游 `@tencent-weixin/openclaw-weixin@2.4.10` 的 14 文件纯协议闭包（MIT；见
 * `src/vendor/openclaw-weixin/SOURCE.md`），改为本地相对 import 后仍按**路径**深引
 * `dist/src/api/api.js` 与 `dist/src/messaging/send.js`。目录结构或符号名一变，深引当场解析失败/拿到
 * undefined；而网关的失败姿势是 `poll-failed` 进日志 + 指数退避 ⇒「静默降级为收不到消息」。所以启动时先对
 * 一遍 4 个符号，缺一个就带着清单非 0 退出。
 *
 * 版本号与接口是两件事，所以分两级：
 *   - 符号缺失/解析失败 ⇒ 阻断启动（exit 78 = 配置错，hint 才出现）；
 *   - 版本号与锁定值不同但符号齐全 ⇒ 只在 stderr 给一条 warning，**照常启动**（接口在就还能用，
 *     拿版本号挡启动只会让「升级后其实没问题」也起不来）。
 */
import { readFileSync } from "node:fs";

export const VENDOR_PACKAGE = "src/vendor/openclaw-weixin";

/** vendor 元数据（`src/vendor/openclaw-weixin/package.json`）的版本；探针文案与自检都以它为准。 */
export const PINNED_VENDOR_VERSION = "2.4.10";

/** 网关真正调用的 5 个符号，以及它们所在的本地 vendor 路径（相对 `src/vendor-probe.ts`）。 */
export const VENDOR_SURFACE: readonly { specifier: string; symbols: readonly string[] }[] = [
	{
		specifier: "./vendor/openclaw-weixin/dist/src/api/api.js",
		symbols: ["getUpdates", "notifyStart", "notifyStop"],
	},
	{
		specifier: "./vendor/openclaw-weixin/dist/src/messaging/send.js",
		symbols: ["sendMessageWeixin"],
	},
	{
		specifier: "./vendor/openclaw-weixin/dist/src/messaging/send-media.js",
		symbols: ["sendWeixinMediaFile"],
	},
];

export type ProbeImporter = (specifier: string) => Promise<Record<string, unknown>>;

export type VendorProbeResult =
	| { ok: true; version: string; warnings: string[] }
	| { ok: false; problems: string[]; hint: string };

const defaultImporter: ProbeImporter = (specifier) => import(specifier);

/** vendored package.json 里记录的版本号；读不到就写 "unknown"（读不到版本本身不算探针失败）。 */
export function installedVendorVersion(): string {
	try {
		const pkgPath = new URL("./vendor/openclaw-weixin/package.json", import.meta.url);
		const raw = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
		return typeof raw.version === "string" ? raw.version : "unknown";
	} catch {
		return "unknown";
	}
}

/**
 * 缺符号时的可操作建议。版本号只在与锁定值**不同**时出现：符号全在时读到的版本经常就是锁定值，
 * 写成「当前 X，本版本锁的是 X」是自相矛盾的无用信息。
 */
export function vendorHint(installed: string): string {
	const expected = VENDOR_SURFACE.flatMap((entry) => entry.symbols).length;
	const lines = [`${VENDOR_PACKAGE} 的目录结构或导出变了：启动需要的 ${expected} 个符号见上面 problems。`];
	if (installed !== "unknown" && installed !== PINNED_VENDOR_VERSION) {
		lines.push(`当前 vendor 版本是 ${installed}，与锁定值 ${PINNED_VENDOR_VERSION} 不同 —— 这很可能就是布局变了的原因。`);
	}
	lines.push(
		`按 ${VENDOR_PACKAGE}/SOURCE.md 的升级步骤恢复到 ${PINNED_VENDOR_VERSION} 的 vendor 文件（不要改回外部 npm 包）`,
		"要跟进新版：核对 src/vendor-probe.ts 的 VENDOR_SURFACE 与 src/gateway.ts / src/login-worker.ts 的本地 import 路径，改完再启网关（符号缺失时网关不启动，避免静默收不到消息）。",
	);
	return lines.join("\n");
}

/** 版本号与锁定值不同但接口还在时的唯一提示（不阻断启动）。 */
export function versionWarning(installed: string): string | undefined {
	if (installed === "unknown" || installed === PINNED_VENDOR_VERSION) return undefined;
	return (
		`${VENDOR_PACKAGE} 的版本是 ${installed}，锁定值是 ${PINNED_VENDOR_VERSION}：5 个符号都在，照常启动；` +
		`若后续出现解析/调用错误，按 ${VENDOR_PACKAGE}/SOURCE.md 核对 PINNED_VENDOR_VERSION 与 vendor 文件。`
	);
}

/**
 * 逐个模块对符号：缺的进 problems（带符号名与路径），一个都不缺才 ok。
 * `importer` 可注入，单测不必真加载 vendor 文件。
 */
export async function probeVendor(
	importer: ProbeImporter = defaultImporter,
	versionOf: () => string = installedVendorVersion,
): Promise<VendorProbeResult> {
	const problems: string[] = [];
	for (const { specifier, symbols } of VENDOR_SURFACE) {
		let mod: Record<string, unknown>;
		try {
			mod = await importer(specifier);
		} catch (error) {
			problems.push(`${specifier} 无法 import：${String((error as Error)?.message ?? error)}`);
			continue;
		}
		const missing = symbols.filter((name) => typeof mod?.[name] !== "function");
		if (missing.length > 0) {
			problems.push(`${specifier} 缺符号：${missing.join(", ")}（typeof !== "function"）`);
		}
	}
	const installed = versionOf();
	if (problems.length === 0) {
		const warning = versionWarning(installed);
		return { ok: true, version: installed, warnings: warning ? [warning] : [] };
	}
	return { ok: false, problems, hint: vendorHint(installed) };
}

/** 供 CLI 用：失败时把清单与建议一次打到 stderr；成功时只在版本漂移时给一条 warning。 */
export async function reportVendorProbe(
	log: (line: string) => void = (line) => console.error(line),
	importer: ProbeImporter = defaultImporter,
	versionOf: () => string = installedVendorVersion,
): Promise<boolean> {
	const probe = await probeVendor(importer, versionOf);
	if (probe.ok) {
		for (const warning of probe.warnings) log(warning);
		return true;
	}
	log(`pi-wechat-gateway 启动失败：${VENDOR_PACKAGE} 的接口和本版本不匹配（不启动，避免静默收不到消息）。`);
	for (const problem of probe.problems) log(`  - ${problem}`);
	log(probe.hint);
	return false;
}
