// P1-3 回归：`/handoff-new` 的两处等待（`waitForIdle` / `newSession`）必须有上界。
//
// 事故形状：`newSession` 先过 `session_before_switch`，pi-subagents 的守卫在「还有后台子代理」时弹一个
// 没有自身超时的 TUI select；没配 `sessionSwitch.promptTimeoutMs` 的机器上（npm 0.90.0）那次 select 没人
// 答就永不 settle ⇒ `waitForIdle` / `newSession` 永不返回 ⇒ 整条派发链挂住。本文件钉三件事：
//   1. `waitForIdle` 永不 settle ⇒ handler 返回、审计 `refuse(reason:"timeout")`、bounded，且 `last-handoff.json`
//      被回滚（同一次交接可重试）；
//   2. `newSession` 永不 settle ⇒ 同型，且挂掉的 attempt 被回滚后一次裸 `/handoff-new` 仍能重放；
//   3. 上界解析：`PI_AGENT_HANDOFF_WAIT_MS` 未设置 / 空串 / 非法 / ≤0 ⇒ 90 000（`Number("") === 0` 陷阱）。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { auditPath } from "../src/audit-log.ts";
import { DEFAULT_WAIT_MS, WAIT_MS_ENV, waitTimeoutMs } from "../src/wait.ts";
import { clearSwitchEnv, createHost, loadExtension, makeAgentDir } from "./harness.mjs";

const BRIEF =
	"Ship the release notes for pi-agent-handoff 0.1.0: read /home/me/pi-agent-handoff/CHANGELOG.md, " +
	"add the 0.1.0 section, then verify with `npm run validate` and report the exit code.";

const WAIT_MS = 25;
/** 不设上界时 handler 不会返回；用它把「挂住」变成一条可断言的失败而不是整轮测试超时。 */
const RACE_MS = 2000;

async function setup(options = {}) {
	const agent = makeAgentDir();
	const mod = await loadExtension(agent.dir);
	const host = createHost((pi) => mod.default(pi), options);
	const stateDir = join(agent.dir, "state", "agent-handoff");
	const read = () => {
		const file = auditPath(stateDir);
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	};
	return { agent, host, read, lastHandoffFile: join(stateDir, "last-handoff.json") };
}

/** 立刻挂住、永不 settle 的等待：宿主里那条没人回答的 TUI select。 */
const never = () => new Promise(() => {});

async function bounded(promise) {
	return Promise.race([promise, new Promise((settle) => setTimeout(() => settle("STILL_WAITING"), RACE_MS))]);
}

test("waitForIdle 永不返回 ⇒ 上界到点后 handler 返回、审计 timeout、去抖时钟回滚", async () => {
	const { agent, host, read, lastHandoffFile } = await setup();
	process.env.PI_AGENT_HANDOFF_WAIT_MS = String(WAIT_MS);
	try {
		const recorded = await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		await host.emit("agent_settled", {});
		assert.ok(existsSync(lastHandoffFile), "tool 记下 brief 时已盖上去抖时钟");

		host.ctx.waitForIdle = never;
		const outcome = await bounded(host.command(""));

		assert.notEqual(outcome, "STILL_WAITING", "waitForIdle 没有上界：命令永不返回（P1-3 的原始形状）");
		assert.equal(outcome, undefined, "超时是正常 return，不是 throw");
		assert.equal(host.calls.newSession.length, 0, "没有等到 idle 就不许换会话");

		const events = read();
		const last = events.at(-1);
		assert.equal(last.event, "refuse");
		assert.equal(last.reason, "timeout");
		assert.equal(last.error, undefined, "timeout 不是异常路径：不记 error 字段");
		assert.equal(last.replay, true, "tool 自己派发的那次");

		const errors = host.notes.filter((note) => note.kind === "error");
		assert.equal(errors.length, 1, "只有 refuse 的那一条 error notify，不重复报错");
		assert.match(errors[0].message, /waitForIdle/, "文案带 label");
		assert.match(errors[0].message, new RegExp(`${WAIT_MS} ms`), "文案带毫秒数");
		assert.match(errors[0].message, /retried/);

		assert.equal(existsSync(lastHandoffFile), false, "回滚到「没有记录」⇒ 重试不被 15 s 去抖挡住");

		// 可重试：同一次交接的 brief 还在（回滚把 pending 与预算一并还原）。
		host.ctx.waitForIdle = async () => true;
		const retry = await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		assert.equal(retry.isError, undefined, `超时必须可重试，得到：${retry.content?.[0]?.text}`);
		assert.equal(retry.terminate, true);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("newSession 永不返回 ⇒ 同型收口，挂掉的那次 attempt 回滚后能被裸 /handoff-new 重放", async () => {
	const { agent, host, read, lastHandoffFile } = await setup();
	process.env.PI_AGENT_HANDOFF_WAIT_MS = String(WAIT_MS);
	try {
		const recorded = await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		await host.emit("agent_settled", {});

		const healthy = host.ctx.newSession;
		let attempted = 0;
		host.ctx.newSession = () => {
			attempted += 1;
			return never();
		};

		const outcome = await bounded(host.command(""));
		assert.notEqual(outcome, "STILL_WAITING", "newSession 没有上界：命令永不返回（P1-3 的原始形状）");
		assert.equal(attempted, 1, "确实走到了换会话这一步");
		assert.equal(host.calls.sendUserMessage.length, 0, "被上界掐掉的换会话不会踢起新会话");

		const last = read().at(-1);
		assert.equal(last.event, "refuse");
		assert.equal(last.reason, "timeout");
		const errors = host.notes.filter((note) => note.kind === "error");
		assert.equal(errors.length, 1, "只有 refuse 的那一条 error notify");
		assert.match(errors[0].message, /newSession/);
		assert.match(errors[0].message, new RegExp(`${WAIT_MS} ms`));

		assert.equal(existsSync(lastHandoffFile), false, "去抖时钟回滚到「没有记录」");

		// 回滚把 pending 放回去了：裸 /handoff-new 重放同一份 brief，不需要再次调用 tool。
		host.ctx.newSession = healthy;
		await host.command("");
		assert.equal(host.calls.newSession.length, 1, "重放真的换了会话");
		assert.equal(host.calls.sendUserMessage.length, 1, "重放把 brief 的指针送进新会话");
		assert.ok(host.calls.sendUserMessage[0].text.includes(recorded.details.briefFile));
		assert.ok(host.calls.sendUserMessage[0].text.startsWith("【pi:handoff:kickoff】 # ship 0.1.0\n\n"), "goal 也在回滚范围内");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("newSession 跑完 withSession 才不返回 ⇒ 换手已发生：记 swapped(lateConfirm)，不回滚、不报错", async () => {
	// 2026-12-10 y700-elden 现场：5 s 就 swapped，但 `newSession` 的 promise 90 s 后才被上界摇醒，
	// handler 把一次**成功**的交接判成 timeout 并回滚（去抖时钟改回旧值 + 一条 Handoff aborted）。
	// 真实成因：`withSession` 里 await 的 `sendUserMessage` 要等新会话把 kickoff 这一轮跑完。
	const { agent, host, read } = await setup();
	process.env.PI_AGENT_HANDOFF_WAIT_MS = String(WAIT_MS);
	try {
		const recorded = await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		await host.emit("agent_settled", {});

		const healthy = host.ctx.newSession;
		host.ctx.newSession = async (opts) => {
			host.calls.newSession.push({ parentSession: opts.parentSession });
			await opts.withSession({
				ui: { notify: (message, kind) => host.notes.push({ message: `[new] ${message}`, kind }) },
				sendUserMessage: async (text, sendOpts) => {
					host.calls.sendUserMessage.push({ text, opts: sendOpts });
				},
				// 真 ReplacedSessionContext 的 model/thinkingLevel 是活 getter（换手后 = 继承目标）；
				// 补上后旧侧 withSession 的继承验证才读得到实况（缺 ⇒ 判 mismatch ⇒ 扣下 kickoff）。
				model: host.ctx.model,
				thinkingLevel: host.ctx.thinkingLevel,
			});
			return never(); // 换手已经落地，但宿主那条 promise 永不 settle（旧调用帧被换掉了）
		};

		const outcome = await bounded(host.command(""));
		assert.notEqual(outcome, "STILL_WAITING", "仍然必须有上界，不能把会话挂住");
		assert.equal(host.calls.sendUserMessage.length, 1, "kickoff 已经投进新会话（不 await 也一样入队）");

		const last = read().at(-1);
		assert.equal(last.event, "swapped", "换手已发生：只记成功，不记 refuse");
		assert.equal(last.lateConfirm, true, "这条是迟到确认，与 session_start 回读那条区分开");
		const errors = host.notes.filter((note) => note.kind === "error");
		assert.equal(errors.length, 0, "一次成功的交接不生产 error notify");
		assert.equal(
			read().filter((line) => line.event === "refuse").length,
			0,
			"没有 refuse（timeout 分支根本没走）",
		);

		host.ctx.newSession = healthy;
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("kickoff 那一轮跑很久（sendUserMessage 不返回）⇒ 不拖住换手：正常记 swapped，不超时", async () => {
	// 这才是 y700-elden 真正的成因：`sendUserMessage()` → `prompt()` → `_startRun()` 要等新会话
	// 把 kickoff 这一轮**跑完**才 resolve，而 `newSession()` await 整个 `withSession`。
	const { agent, host, read } = await setup();
	process.env.PI_AGENT_HANDOFF_WAIT_MS = String(WAIT_MS);
	try {
		const recorded = await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		await host.emit("agent_settled", {});

		const healthy = host.ctx.newSession;
		host.ctx.newSession = async (opts) => {
			host.calls.newSession.push({ parentSession: opts.parentSession });
			await opts.withSession({
				ui: { notify: (message, kind) => host.notes.push({ message: `[new] ${message}`, kind }) },
				sendUserMessage: (text, sendOpts) => {
					host.calls.sendUserMessage.push({ text, opts: sendOpts });
					return never(); // 新会话的第一轮一直在跑
				},
				// 真 ReplacedSessionContext 的 model/thinkingLevel 是活 getter（换手后 = 继承目标）；
				// 补上后旧侧 withSession 的继承验证才读得到实况（缺 ⇒ 判 mismatch ⇒ 扣下 kickoff）。
				model: host.ctx.model,
				thinkingLevel: host.ctx.thinkingLevel,
			});
			return { cancelled: false };
		};

		const outcome = await bounded(host.command(""));
		assert.notEqual(outcome, "STILL_WAITING", "不 await kickoff ⇒ withSession 立即返回，newSession 不该挂住");
		const kinds = read().map((line) => `${line.event}/${line.reason ?? ""}`);
		assert.equal(kinds.at(-1), "swapped/", `没超时也没报错，而是直接换了会话（实际审计：${kinds.join(" | ")}）`);
		assert.notEqual(read().at(-1).lateConfirm, true, "走的是正常完成路径，不是靠上界兑底的迟到确认（否则 kickoff 仍在拖住换手）");
		assert.equal(host.notes.filter((note) => note.kind === "error").length, 0);
		host.ctx.newSession = healthy;
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("PI_AGENT_HANDOFF_WAIT_MS 未设置/空串/非法/≤0 ⇒ 90 000（Number(\"\") === 0 陷阱）", () => {
	const saved = process.env[WAIT_MS_ENV];
	try {
		assert.equal(DEFAULT_WAIT_MS, 90_000, "默认上界");
		delete process.env[WAIT_MS_ENV];
		assert.equal(waitTimeoutMs(), 90_000, "未设置");
		for (const raw of ["", "   ", "\n"]) {
			process.env[WAIT_MS_ENV] = raw;
			assert.equal(waitTimeoutMs(), 90_000, `空白串 ${JSON.stringify(raw)} 必须回落默认值而不是 0 ms`);
		}
		for (const raw of ["abc", "0", "-5", "NaN", "Infinity"]) {
			process.env[WAIT_MS_ENV] = raw;
			assert.equal(waitTimeoutMs(), 90_000, `非法/非正 ${raw} 回落默认值`);
		}
		process.env[WAIT_MS_ENV] = "1500";
		assert.equal(waitTimeoutMs(), 1500, "合法值原样生效");
	} finally {
		if (saved === undefined) delete process.env[WAIT_MS_ENV];
		else process.env[WAIT_MS_ENV] = saved;
	}
});
