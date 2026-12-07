/**
 * pi-auto-jobs —— 会话内等待件：`auto_timer` / `auto_bg` / `/timer`。
 *
 * 只做两件事，都靠 pi-mailbox 在**事件真的发生**时叫醒本会话：
 *   1. `auto_timer`：相对时长到点唤醒（25m/90s/2h），不阻塞、不烧 token；同一 cwd 默认只留一次。
 *   2. `auto_bg`：后台命令（跑批/编译/长测试），进程真的结束（rc 落盘）时唤醒，带日志尾。
 *
 * 边界：不读会话开关、不写 `session-<pid>.json`、不拉起/收工会话；状态在
 * `timers/<pid>.json`、`bg/<pid>.json` 与各自的 out.log/rc。
 * 进程死掉就不再有唤醒（会话内计时器，不跨进程）；会话没了用 `auto_bg list` 下次收货。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { audit, inChildProcess } from "../src/state.ts";
import { createJobsRuntime } from "../src/jobs/runtime.ts";
import { registerBg } from "../src/jobs/bg-tool.ts";
import { registerTimer } from "../src/jobs/timer.ts";
import { pruneDeadTimerFiles, writeTimers } from "../src/jobs/timers.ts";

export default function (pi: ExtensionAPI) {
	if (inChildProcess()) return;
	const rt = createJobsRuntime(pi);

	registerTimer(rt);
	registerBg(rt);

	pi.on("session_start", async (_event, ctx) => {
		rt.ctxRef = ctx;
		// 恢复磁盘上的计时器（跨 /new、/resume 与崩溃重启）；死进程的残留件顺手清掉
		const pruned = pruneDeadTimerFiles();
		if (pruned) audit({ kind: "timer-prune", removed: pruned, cwd: ctx.cwd });
		rt.reconcileTimers();
		rt.refreshBgPoller();
		rt.paintStatus(ctx);
	});

	pi.on("session_shutdown", async (event) => {
		for (const h of rt.timerHandles.values()) clearTimeout(h);
		rt.timerHandles.clear();
		if (rt.bgPoller) {
			clearInterval(rt.bgPoller);
			rt.bgPoller = undefined;
		}
		// 进程真退出（quit）才丢计时器；`/reload`、`/new`、交棒都是同一进程换实例，留着给新实例重新 arm。
		if (event.reason === "quit") writeTimers([]);
	});
}
