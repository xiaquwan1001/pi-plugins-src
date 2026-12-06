/**
 * 投递通道：pi-mailbox 的**文件信箱写方**（本仓不 import pi-mailbox，保持单向依赖）。
 *
 * 信箱根与 pi-mailbox:mailboxRoot 同式：`PI_MAILBOX_DIR` > 旧名 `PI_AUTO_MAILBOX_DIR` /
 * `PI_WECHAT_MAILBOX` > `<home>/.pi/agent/mailbox`；空串按未设，`~` 展开成 home。
 * 真正的注入由 pi-mailbox 插件负责；这里只负责「写一条」与 `off` 时清场。
 *
 * 本文件依赖 paths.audit（去重/失败留痕）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { audit } from "./paths.ts";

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
