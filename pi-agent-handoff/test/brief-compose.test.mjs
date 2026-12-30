// brief 收尾段（closingSection / unclosedItems / mergeHumanSection）：N2–N4 的行为判据。
//
// 钉住的契约（PLAN lane A）：
//   1. next marker 全文只在任务板快照出现一次，「未收尾项」只留指针；marker 带 checkpoints 时给紧凑摘要
//      （unverified/doing/pending 优先，最多几行，含 id/title/status/evidence 指针）；
//   2. active 任务带 progress/progress_note/attempt/needs/last_error/checkpoints 时显示紧凑进度/检查点摘要；
//   3. acceptance 参数为空但 brief 正文已有验收段 ⇒ 不再报「未显式给出 acceptance」（阴性对照：正文没有验收段时仍报）；
//   4. 脏工作区 >10 行显式写「另有 N 项未列出」，并注明可能含历史遗留、先用 git log/status 核实；
//   5. 手写 brief 的 human 参数并入 `## 卡人的项（不要再试，等用户）`（正文已有该节则不重复）。
import assert from "node:assert/strict";
import test from "node:test";

import { closingSection, mergeHumanSection, summarizeCheckpoints, unclosedItems } from "../src/brief-compose.ts";

const taskboardJson = (overrides = {}) =>
	JSON.stringify({
		ok: true,
		line: "taskboard total=1 todo=0 done=0 ready=1 next=t-1 overdue=0 stale=0 blocked=0 archived=0",
		active: [],
		unaccepted: 0,
		nextMarker: null,
		...overrides,
	});

const gitDirty = (count) => Array.from({ length: count }, (_, i) => ` M file-${i}.txt`).join("\n");

test("closingSection：next marker 全文只出现一次，未收尾项只留指针", () => {
	const markerText = "继续下一批 K0/K1";
	const exec = (file) => {
		if (file === "taskboard") {
			return taskboardJson({
				nextMarker: { next: markerText, todo: "T57.md", human: "等用户重启" },
			});
		}
		if (file === "git") return " M src/a.js\n";
		return "";
	};
	const section = closingSection("/tmp/proj", exec, "npm test rc=0", "brief body 够长 enough for the gate");
	assert.equal(section.split(markerText).length - 1, 1, "next marker 全文只在任务板快照出现一次");
	assert.match(section, /pi-auto next marker：继续下一批 K0\/K1 \| todo: T57\.md \| human: 等用户重启/);
	assert.match(section, /next marker 仍挂着（正文见上方任务板快照/);
	const items = unclosedItems("/tmp/proj", exec);
	assert.ok(items.some((i) => /next marker 仍挂着/.test(i)), "收尾闸仍报 dangling marker");
	assert.equal(items.join("\n").includes(markerText), false, "未收尾项不重复 next 全文（只留指针）");
});

test("closingSection：旧快照允许 JSON 字符串、缺失字段和未知状态，不套用写入校验", () => {
	const checkpoints = JSON.stringify([null, { status: "legacy", evidence: "legacy.log" }, { id: "A", status: "doing" }]);
	const nextMarker = { next: "继续", checkpoints };
	const section = closingSection("/tmp/proj", (file) => file === "taskboard" ? taskboardJson({ nextMarker }) : "");
	assert.match(section, /\? \[legacy\] — 证据: legacy\.log/);
	assert.ok(section.includes("A [doing]") && section.indexOf("A [doing]") < section.indexOf("legacy.log"));
});

test("closingSection：next marker 的 checkpoints 给紧凑摘要（未验证优先、最多几行、含证据指针）", () => {
	const checkpoints = [
		{ id: "K0", title: "准备报告", status: "done", evidence: "reports/k0.md" },
		{ id: "K1", title: "起机取证", status: "unverified", evidence: "reports/k1.md" },
		{ id: "K2", title: "写 PR", status: "doing", evidence: "reports/k2.md" },
		{ id: "K3", title: "合并", status: "pending" },
	];
	const exec = (file) => {
		if (file === "taskboard") return taskboardJson({ nextMarker: { next: "继续", checkpoints } });
		if (file === "git") return "";
		return "";
	};
	const section = closingSection("/tmp/proj", exec, "npm test rc=0", "brief body");
	assert.match(section, /next marker 检查点/);
	assert.match(section, /K1 \[unverified\] 起机取证 — 证据: reports\/k1\.md/);
	assert.match(section, /K2 \[doing\] 写 PR/);
	assert.ok(section.indexOf("K1 [unverified]") < section.indexOf("K0 [done]"), "未验证项排在已完成之前");
});

test("closingSection：active 任务带 progress/progress_note/attempt/needs/last_error/checkpoints 时显示紧凑摘要", () => {
	const exec = (file) => {
		if (file === "taskboard") {
			return taskboardJson({
				active: [
					{
						id: "t-1",
						state: "doing",
						title: "恢复设备",
						acceptance: "scripts/check-doctor.sh FAIL=0",
						progress: 40,
						progress_note: "K1 做完，K2 卡在 boot_b",
						attempt: 2,
						needs: "等用户重启",
						last_error: "probe timeout",
						checkpoints: [
							{ id: "K0", title: "准备", status: "done", evidence: "r0.md" },
							{ id: "K1", title: "起机", status: "doing", evidence: "r1.md" },
						],
					},
				],
			});
		}
		if (file === "git") return "";
		return "";
	};
	const section = closingSection("/tmp/proj", exec, "npm test rc=0", "brief body");
	assert.match(section, /进度 40%.*K1 做完，K2 卡在 boot_b/);
	assert.match(section, /attempt 2/);
	assert.match(section, /等: 等用户重启/);
	assert.match(section, /上次失败: probe timeout/);
	assert.match(section, /K1 \[doing\] 起机 — 证据: r1\.md/);
});

test("closingSection：active 任务 progress=0 且无进度备注时不输出「进度 0%」噪声；progress>0 正常输出", () => {
	const activeBase = {
		id: "t-0",
		state: "todo",
		title: "新开任务",
		acceptance: "npm test rc=0",
		progress: 0,
	};
	const zeroExec = (file) => {
		if (file === "taskboard") return taskboardJson({ active: [activeBase] });
		if (file === "git") return "";
		return "";
	};
	const zeroSection = closingSection("/tmp/proj", zeroExec, "npm test rc=0", "brief body");
	assert.equal(zeroSection.includes("进度 0%"), false, "0 值不输出进度噪声");
	assert.match(zeroSection, /- t-0 \[todo\] 新开任务 · 验收: npm test rc=0/);
	assert.equal(/\n  · /.test(zeroSection), false, "无任何摘要字段时不附加空摘要行");

	// progress_note 非空时仍输出备注（即使 progress=0）。
	const noteExec = (file) => {
		if (file === "taskboard") return taskboardJson({ active: [{ ...activeBase, progress_note: "刚起头" }] });
		if (file === "git") return "";
		return "";
	};
	const noteSection = closingSection("/tmp/proj", noteExec, "npm test rc=0", "brief body");
	assert.equal(noteSection.includes("进度 0%"), false);
	assert.match(noteSection, /\n  · 刚起头/);

	// progress=40 仍正常输出进度百分比。
	const fortyExec = (file) => {
		if (file === "taskboard") return taskboardJson({ active: [{ ...activeBase, progress: 40 }] });
		if (file === "git") return "";
		return "";
	};
	const fortySection = closingSection("/tmp/proj", fortyExec, "npm test rc=0", "brief body");
	assert.match(fortySection, /\n  · 进度 40%/);
});

test("closingSection：acceptance 参数为空但 brief 正文已有验收段 ⇒ 不再报「未显式给出 acceptance」", () => {
	const exec = (file) => {
		if (file === "taskboard") return taskboardJson();
		if (file === "git") return "";
		return "";
	};
	const bodies = [
		"背景…\n## 验收\nnpm test rc=0",
		"背景…\n### 验收标准\n运行 scripts/check.sh",
		"背景…\n## 验收标准（acceptance）\n运行 scripts/check.sh",
		"背景…\n验收（本批）：所有新读数写回报告",
		"背景…\n验收：所有新读数写回报告",
		"背景…\n## Acceptance\nnpm run validate",
	];
	for (const body of bodies) {
		const section = closingSection("/tmp/proj", exec, undefined, body);
		assert.equal(section.includes("未显式给出 acceptance"), false, `正文已有验收段，不应再报假阴：${body}`);
	}

	// 阴性对照：正文没有验收段时提示保留。
	const plain = closingSection("/tmp/proj", exec, undefined, "背景…只提到验收两个字，没有验收小节");
	assert.match(plain, /未显式给出 acceptance/);
	// 阴性：行文中出现「验收（…）」不算正文已给验收。
	const inline = closingSection("/tmp/proj", exec, undefined, "背景…这项待补验收（等用户确认）后再做");
	assert.match(inline, /未显式给出 acceptance/);
	// 阴性：`## 缺 acceptance` 这类否定标题不算正文已给验收。
	const negativeHeading = closingSection("/tmp/proj", exec, undefined, "背景…\n## 缺 acceptance\n先补齐");
	assert.match(negativeHeading, /未显式给出 acceptance/);
	// 参数显式给出时也不报。
	const withParam = closingSection("/tmp/proj", exec, "npm test rc=0", "背景…");
	assert.equal(withParam.includes("未显式给出 acceptance"), false);
});

test("closingSection：脏工作区 >10 行时显式写「另有 N 项未列出」并提示先用 git log/status 核实", () => {
	const exec = (file) => {
		if (file === "taskboard") return taskboardJson();
		if (file === "git") return gitDirty(13);
		return "";
	};
	const section = closingSection("/tmp/proj", exec, "npm test rc=0", "brief body");
	assert.match(section, /脏工作区（13 项未提交/);
	assert.match(section, /可能含历史遗留/);
	assert.match(section, /先用 git log\/status 核实/);
	assert.match(section, /另有 3 项未列出/);

	const small = closingSection(
		"/tmp/proj",
		(file) => {
			if (file === "taskboard") return taskboardJson();
			if (file === "git") return gitDirty(7);
			return "";
		},
		"npm test rc=0",
		"brief body",
	);
	assert.equal(small.includes("另有"), false, "未超上限不显示截断提示");
});

test("mergeHumanSection：无该节时追加；已有该节时新 human 以「（补充）」追加、已包含不重复", () => {
	const brief = "背景与待办，足够长以通过长度门。";
	const merged = mergeHumanSection(brief, "等用户重启设备");
	assert.ok(merged.startsWith(brief));
	assert.match(merged, /## 卡人的项（不要再试，等用户）\n等用户重启设备/);

	// 已有该节：新 human 不再静默丢弃，追加到该节内并保留原文。
	const already = `${brief}\n\n## 卡人的项（不要再试，等用户）\n原卡人项`;
	const appended = mergeHumanSection(already, "等用户重启设备");
	assert.ok(appended.startsWith(already), "原卡人项保留");
	assert.match(appended, /原卡人项\n（补充）等用户重启设备/);

	// 已有该节且文本已包含：不重复追加。
	const contains = `${brief}\n\n## 卡人的项（不要再试，等用户）\n等用户重启设备`;
	assert.equal(mergeHumanSection(contains, "等用户重启设备"), contains, "已包含不重复追加");

	// 该节不在末尾：补充内容留在该节内、插在下一个标题之前。
	const middle = `${brief}\n\n## 卡人的项（不要再试，等用户）\n原卡人项\n\n## 最近提交\nlog`;
	const middleMerged = mergeHumanSection(middle, "等用户重启设备");
	assert.match(middleMerged, /原卡人项\n（补充）等用户重启设备\n\n## 最近提交/, "补充内容不落到下一节之后");

	assert.equal(mergeHumanSection(brief, "   "), brief, "human 为空不追加");
});

test("summarizeCheckpoints：空/坏数据安全、状态优先级稳定", () => {
	assert.deepEqual(summarizeCheckpoints(undefined), []);
	assert.deepEqual(summarizeCheckpoints([]), []);
	const lines = summarizeCheckpoints([
		{ id: "a", title: "done", status: "done" },
		{ id: "b", title: "failed", status: "failed" },
		{ id: "c", title: "unverified", status: "unverified" },
		{ id: "d", title: "doing", status: "doing" },
	], 3);
	assert.equal(lines.length, 4, "3 行 + 1 行「另有」");
	assert.match(lines[0], /c \[unverified\]/);
	assert.match(lines[1], /d \[doing\]/);
	assert.match(lines.join("\n"), /另有 1 项检查点未列出/);
});
