#!/usr/bin/env node
/**
 * 内部 watcher：由 `spawn({notifyOnDone:true})` 以 detached 方式拉起，观察一个子会话的收尾并投一次通知。
 * 用法：pi-peer-agent-notify-watch.mjs <notify-record.json>（不直接暴露给用户；无参数则 usage exit 2）。
 */
import { runNotifyWatcher } from "../src/completion.mjs";

const recordFile = process.argv[2];
if (!recordFile || recordFile === "--help" || recordFile === "-h") {
	process.stderr.write("usage: pi-peer-agent-notify-watch.mjs <notify-record.json>\n");
	process.exitCode = 2;
} else {
	try {
		await runNotifyWatcher(recordFile);
	} catch (error) {
		// fail-soft：watcher 坏了只写 stderr，不影响任何别的面
		process.stderr.write(`pi-peer-agent-notify-watch: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
