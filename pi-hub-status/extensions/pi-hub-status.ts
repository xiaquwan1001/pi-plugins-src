/**
 * pi-hub-status —— 一个只读的 `/hub` 命令：把本机 pi-hub 的当前状态摊成几行给人看。
 *
 * 设计边界（刻意做薄，不碰 hub 的业务逻辑）：
 *   - 只读：读 hub 自己的 `listen.json` + 打一次 `GET /v1/health`，不写任何文件、不改任何设置、不建会话；
 *   - 单一真源：地址解析与 hub 的 CLI 同优先级（env > listen.json > 默认），格式化的全是 hub 自己暴露的字段；
 *   - 一个命令、无工具、无事件钩子：hub 挂了也就一条提示，绝不影响会话其它行为。
 *
 * 判据全在 `src/status.ts`（纯函数，可离线单测），本文件只做 I/O 与渲染。
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { formatHealth, formatUnreachable, resolveHubTarget, type HealthPayload } from "../src/status.ts";

/** 与 hub 的 `src/listen.mjs` 同源：`PI_HUB_CONFIG_DIR` 覆盖，默认 `~/.config/pi-hub`。 */
function configDir(env: NodeJS.ProcessEnv): string {
	return env.PI_HUB_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "pi-hub");
}

function readListenFile(dir: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(path.join(dir, "listen.json"), "utf8"));
	} catch {
		return null;
	}
}

/**
 * 打一次 `/v1/health`。3s 超时：hub 没起时这条路等于连本地关闭端口（立即 ECONNREFUSED），
 * 但 hub 挂在反代/隧道地址后面、那个地址不回应时不能把会话卡住 —— 所以 `AbortSignal.timeout` 是必需的。
 */
async function probe(url: string): Promise<{ ok: true; health: HealthPayload } | { ok: false; error: string }> {
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
		if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
		return { ok: true, health: (await res.json()) as HealthPayload };
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("hub", {
		description: "Show this machine's pi-hub status (read-only: listen address + /v1/health)",
		handler: async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
			const env = process.env;
			const target = resolveHubTarget({ env, listen: readListenFile(configDir(env)) });
			const got = await probe(`${target.baseUrl}/v1/health`);
			ctx.ui.notify(got.ok ? formatHealth(got.health, target).join("\n") : formatUnreachable(got.error, target), got.ok ? "info" : "warning");
		},
	});
}
