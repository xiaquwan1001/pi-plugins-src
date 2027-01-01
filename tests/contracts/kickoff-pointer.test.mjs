// C42: check actual local kickoff messages, not just the shared formatter.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { KICKOFF_POINTER_PREFIX } from "pi-plugin-kit";
import { createHost, loadExtension } from "../../pi-agent-handoff/test/harness.mjs";
import { makeIsolation } from "../../pi-peer-agent/test/helpers.mjs";
import { createTask, dispatchTasks } from "../../pi-taskboard/src/core.mjs";
import { waitForFile, writeFakePi } from "../../pi-taskboard/test/helpers.mjs";

const spec = "SPEC_ONLY: inspect this workspace.\n".repeat(100);
const acceptance = "EVIDENCE_ONLY: report the test count.";

function checkPointer(prompt, root, expectedFile) {
	assert.doesNotMatch(prompt, /SPEC_ONLY|EVIDENCE_ONLY|--worker/, "brief leaked into kickoff");
	assert.equal(prompt.split(KICKOFF_POINTER_PREFIX).length, 2, "expected exactly one pointer");
	const paths = [...prompt.matchAll(/^  (.+)$/gm)].map(match => match[1]);
	assert.equal(paths.length, 1, "expected one standalone file path");
	const [file] = paths;
	assert.ok(isAbsolute(file) && !relative(root, file).startsWith(".."), "expected a local fixture path");
	if (expectedFile) assert.equal(file, expectedFile);
	const saved = readFileSync(file, "utf8");
	assert.ok(!saved.includes(KICKOFF_POINTER_PREFIX), "pointer must not lead to another pointer");
	assert.ok(saved.includes(spec) && saved.includes(acceptance), "one read must recover the full task and acceptance");
	return saved;
}

test("handoff: replacement session gets one pointer by default", async t => {
	const { root, env, cleanup } = makeIsolation();
	t.after(cleanup);
	const extension = await loadExtension(env.PI_CODING_AGENT_DIR);
	const host = createHost(extension.default, { cwd: root });
	await host.command(spec + acceptance);
	assert.equal(host.calls.sendUserMessage.length, 1);
	checkPointer(host.calls.sendUserMessage[0].text, root);
});

// Exercise the real --kickoff-file reader and peer archive; replace only the HTTP boundary.
function peerRunner(root) {
	const cli = fileURLToPath(new URL("../../pi-peer-agent/bin/pi-peer-agent.mjs", import.meta.url));
	const mock = join(root, "fake-hub.mjs");
	writeFileSync(mock, `
		import { writeFileSync } from "node:fs";
		globalThis.fetch = async (url, init) => {
			const path = new URL(url).pathname;
			if (init.method === "GET") return Response.json({ sessions: [] });
			if (path === "/v1/sessions") return Response.json({ session: { id: "peer" } }, { status: 201 });
			if (path !== "/v1/sessions/peer/prompt") throw new Error(path);
			writeFileSync("prompt.txt", JSON.parse(init.body).text, { flag: "wx" });
			return Response.json({ ok: true });
		};
	`);
	return (_, args, { env, cwd }) => spawnSync(process.execPath, ["--import", mock, cli, ...args], {
		cwd, encoding: "utf8", timeout: 5000,
		env: { ...env, PI_HUB_URL: "http://127.0.0.1:1", PI_HUB_TOKEN: "fixture" },
	});
}

for (const transport of ["headless", "subagent", "peer"]) {
	test(`taskboard → ${transport}: one read reaches the bound worker brief`, async t => {
		const { root: cwd, env, cleanup } = makeIsolation();
		t.after(cleanup);
		const fake = transport === "headless" ? writeFakePi({ dir: cwd, env }) : undefined;
		const { task } = createTask({ cwd, title: "Review", spec, acceptance }, { env });
		const prompts = [];
		const result = await dispatchTasks({ cwd, transport }, {
			env,
			peerRun: transport === "peer" ? peerRunner(cwd) : undefined,
			executeTool(_, args) { prompts.push(args.task); return { details: { runId: "child" } }; },
		});
		assert.equal(result.dispatched?.length, 1, JSON.stringify(result));
		const [entry] = result.dispatched;
		if (transport === "headless") {
			await waitForFile(fake.out);
			const { argv } = JSON.parse(readFileSync(fake.out, "utf8"));
			assert.ok(!argv.some(arg => arg.startsWith("@")), "Pi would inline @file");
			assert.doesNotMatch(argv.join(" "), /SPEC_ONLY|EVIDENCE_ONLY/);
			prompts.push(argv.at(-1));
		} else if (transport === "peer") {
			prompts.push(readFileSync(join(cwd, "prompt.txt"), "utf8"));
		}
		assert.equal(prompts.length, 1);
		const saved = checkPointer(prompts[0], cwd, transport === "peer" ? undefined : entry.brief_path);
		if (transport === "peer") {
			assert.ok(saved.includes(readFileSync(entry.brief_path, "utf8")), "peer must archive the actual worker brief");
		}
		assert.ok(saved.includes(`id=${task.id}`));
		const refs = [...saved.matchAll(/<动作> --worker (\S+)/g)];
		assert.equal(refs.length, 1, "one worker binding, no task ID to transcribe in the command");
		assert.equal(basename(entry.brief_path), `${task.id}-${refs[0][1]}.md`, "report binding matches the dispatch receipt");
	});
}
