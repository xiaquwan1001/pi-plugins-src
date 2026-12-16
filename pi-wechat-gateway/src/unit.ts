/**
 * systemd 单元的纯函数层（CLI 内部 helper，不是包根公开 API）。
 *
 * 2026-12-16 从 main.ts 抽到内部模块：`install`（CLI）与 `test/unit-render.test.mjs` 直接 import 这里；
 * 发布入口 `src/main.ts` 只保留 C19 契约门读的 `renderUnit`/`parseExecStart` 两个锚点，其余不再从包根暴露。
 * 纯函数：不做 I/O、不读 env（`missingExecStartTargets` 的 `exists` 可注入）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 包根（本文件在 src/ 下，上一级即包根）：install 生成的 WorkingDirectory / ExecStart 都以它为准。 */
export function packageRoot(): string {
	return path.resolve(fileURLToPath(new URL("..", import.meta.url)));
}

/** 单元模板里的占位符。模板自己只写占位符，本机路径只出现在 install 生成的那份里。 */
export const UNIT_PLACEHOLDER = { node: "@NODE@", packageRoot: "@PKG_ROOT@", bin: "@BIN@" } as const;

/**
 * systemd 的一个执行参数：含空白/引号才加双引号（否则会被拆成两个参数），`%` 要写成 `%%`
 * （否则 systemd 当 specifier 展开，装在家目录带 `%` 的机器上会直接报错），引号内 `"` 用 `\"` 转义。
 */
function systemdArg(value: string): string {
	const escaped = value.replaceAll("%", "%%");
	return /[\s"'\\]/.test(value) ? `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : escaped;
}

/** `ExecStart=` 的参数拆分（只认双引号分组 + `%%` 反转义），给 install 自检与单测用。 */
export function parseExecStart(unit: string): string[] {
	const line = unit.split("\n").find((l) => l.startsWith("ExecStart="));
	if (!line) return [];
	const body = line.slice("ExecStart=".length);
	const args: string[] = [];
	let current = "";
	let quoted = false;
	let started = false;
	for (let i = 0; i < body.length; i++) {
		const ch = body[i];
		if (quoted && ch === "\\" && i + 1 < body.length) {
			current += body[++i];
			continue;
		}
		if (ch === '"') {
			quoted = !quoted;
			started = true;
			continue;
		}
		if (!quoted && /\s/.test(ch)) {
			if (started || current) args.push(current);
			current = "";
			started = false;
			continue;
		}
		current += ch;
		started = true;
	}
	if (started || current) args.push(current);
	return args.map((a) => a.replaceAll("%%", "%"));
}

/** ExecStart 里「应该是现有文件」的参数（跳过 argv[0] 以外的非路径参数，如 `run`）。 */
export function execStartTargets(unit: string): string[] {
	return parseExecStart(unit).filter((arg) => arg.startsWith("/"));
}

/**
 * 把 systemd 模板渲染成本机可用的单元（**纯函数**：不做 I/O、不读 env，测试直接传假包根）。
 * `install` 只负责读模板 + 写文件 + 拿运行态（`process.execPath` / 包根）。
 */
export function renderUnit(template: string, input: { execPath: string; packageRoot: string }): string {
	const bin = path.join(input.packageRoot, "bin", "pi-wechat-gateway.mjs");
	return template
		.replaceAll(UNIT_PLACEHOLDER.node, systemdArg(input.execPath))
		.replaceAll(UNIT_PLACEHOLDER.bin, systemdArg(bin))
		.replaceAll(UNIT_PLACEHOLDER.packageRoot, systemdArg(input.packageRoot));
}

/** install 自检：渲染后 ExecStart 指向的文件必须真的存在，否则写下去只会让单元反复 failed。 */
export function missingExecStartTargets(unit: string, exists: (file: string) => boolean = fs.existsSync): string[] {
	return execStartTargets(unit).filter((file) => !exists(file));
}

/**
 * 首装引导（纯函数，单测能查顺序与 linger）：顺序是 **login → start → status**，
 * 并说清 linger —— systemd --user 默认随登录会话存活，退出登录停 = 全仓收不到微信。
 */
export function installNextSteps(paths: { link: string; unitPath: string }): string[] {
	return [
		`命令行：${paths.link}`,
		`系统单元：${paths.unitPath}（enabled，ExecStart 已自检）`,
		"",
		"下一步（按顺序）：",
		"  1. pi-wechat-gateway login    # 没配对过先扫码（会停网关 → 二维码 → 成功后自动 start）",
		"  2. pi-wechat-gateway start    # login 已拉起就跳过",
		"  3. pi-wechat-gateway status   # 看 heartbeatFresh=true 才算真的好",
		"",
		"重要：systemd --user 默认只随登录会话存活，退出登录即停 ——",
		"      网关是单通道，停 = 全仓收不到微信。要它常驻（推荐）：",
		"      loginctl enable-linger $USER",
		"排障：systemctl --user status pi-wechat-gateway / journalctl --user -u pi-wechat-gateway -n 50",
	];
}
