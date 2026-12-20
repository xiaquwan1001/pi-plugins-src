/**
 * pi-auto-boot —— 开机简报（boot-brief）的独立 L2 扩展（拆自 pi-auto）。
 *
 * 做：`PI_HUB_BOOT=1` + `session_start` 的 `reason==="startup"` 时，按 `units/boot/index.ts` 的判据
 *     读 `.pi/boot/INBOX.md` / `.pi/boot/pointers` → 认领（rename CAS）→ 经共享 waker 投一条 → 审计。
 * 不做：不 spawn/不拉会话（归启动方）、不改启动方配置、不解析项目文档文法、不建账本（rename 即 CAS）；
 *      `PI_HUB_BOOT` 非开启时零注入/零审计；子代理 / async runner（`inChildProcess`）不参与。
 *
 * 状态根与审计走 `pi-auto-core`（`bootConsumedRoot` 根解析仍归 core，本包不自拼状态路径）；
 * 唤醒复用 `pi-auto-core` 的进程内共享槽（与 pi-auto / timer / bg 同一队列：`off` 的 `clear(cwd)` 能清掉
 * 已排队的 boot 唤醒，跨 kind 合并窗口语义保持）；消息注入走 `pi-session-inject#injectUserMessage`。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { injectUserMessage } from "pi-session-inject";
import {
	audit,
	clearSharedWaker,
	createWaker,
	getSharedWaker,
	inChildProcess,
	offerSharedWaker,
} from "pi-auto-core";
import type { WakeMessage } from "pi-auto-core";

import { createBootBriefUnit } from "../src/units/boot/index.ts";

export default function (pi: ExtensionAPI) {
	// 子代理 / async runner：与 pi-auto 同口径，不参与（也不留状态文件）。
	if (inChildProcess()) return;

	const ownWaker = createWaker((text, options) => injectUserMessage(pi, text, { deliverAs: options.deliverAs }));
	offerSharedWaker(ownWaker);
	const wake = (message: WakeMessage): void => {
		(getSharedWaker() ?? ownWaker).wake(message);
	};
	// 开机简报：只在启动方开机拉起（PI_HUB_BOOT=1）且本进程第一次 session_start 时投一条。
	// 注入复用共享 waker（不另写投递路径）；消费（认领 rename）在单元内，失败只审计不影响会话。
	const bootBrief = createBootBriefUnit({
		inject: (text, options, cwd) => wake({ text, kind: "boot", cwd, deliverAs: options.deliverAs }),
	});

	pi.on("session_start", async (event, ctx) => {
		try {
			bootBrief.onSessionStart(event, ctx.cwd);
		} catch (error) {
			audit({ kind: "boot-brief error", error: String(error) });
		}
	});

	pi.on("session_shutdown", async () => {
		if (getSharedWaker() === ownWaker) clearSharedWaker(ownWaker);
		ownWaker.dispose();
	});
}
