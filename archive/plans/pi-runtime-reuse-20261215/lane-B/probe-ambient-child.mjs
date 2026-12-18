// Marginal cost of one foreground child session, with and without ambient extensions.
// Mirrors the loader options pi-subagents builds in
// work/pi-subagents/src/runs/shared/child-session.ts:575-588 (one DefaultResourceLoader per child),
// so `off` is the current default and `on` is the opt-in switch under test.
//
// usage: node probe-ambient-child.mjs off|on [children=3] [childCwd]
// A childCwd different from the parent's cwd is the worse case: pi's extension module cache is a
// single global slot keyed by cwd (REPORT.md 3.1), so the child recompiles the ambient modules.
// Prints one JSON line per phase; PSS comes from /proc/self/smaps_rollup (same unit as probes/extcost.mjs).
import fs from "node:fs";

const PKG = "/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent";
const agentDir = "/home/xuqianhui/.pi/agent";
const cwd = "/home/xuqianhui/pi-plugins";
const mode = process.argv[2] === "on";
const children = Number(process.argv[3] ?? 3);
const childCwd = process.argv[4] ?? cwd;

function pss() {
	const s = fs.readFileSync("/proc/self/smaps_rollup", "utf8");
	return +(Number((s.match(/^Pss:\s+(\d+)/m) || [])[1] || 0) / 1024).toFixed(1);
}
function emit(row) {
	console.log(JSON.stringify(row));
}

const started = performance.now();
const pi = await import(PKG + "/dist/index.js");
const importMs = +(performance.now() - started).toFixed(0);
emit({ phase: "sdk-import", pss: pss(), ms: importMs });

const rt = await pi.ModelRuntime.create();
emit({ phase: "model-runtime", pss: pss(), childCwd });

// The parent session that owns this process: ambient extensions are always loaded there.
const parentLoader = new pi.DefaultResourceLoader({ cwd, agentDir });
const parentStart = performance.now();
await parentLoader.reload();
const parentExtensions = parentLoader.getExtensions();
emit({
	phase: "parent-loader",
	ms: +(performance.now() - parentStart).toFixed(0),
	pss: pss(),
	extensions: parentExtensions.extensions.length,
	errors: parentExtensions.errors.length,
});

for (let i = 0; i < children; i += 1) {
	const before = pss();
	const loaderStart = performance.now();
	const loader = new pi.DefaultResourceLoader({
		cwd: childCwd,
		agentDir,
		noExtensions: !mode,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [],
	});
	await loader.reload();
	const loadMs = +(performance.now() - loaderStart).toFixed(0);
	const afterLoad = pss();
	const loaded = loader.getExtensions();
	const sessionStart = performance.now();
	const { session } = await pi.createAgentSession({
		cwd: childCwd,
		agentDir,
		modelRuntime: rt,
		resourceLoader: loader,
		sessionManager: pi.SessionManager.inMemory(),
	});
	await session.bindExtensions({ mode: "print", onError: (e) => emit({ phase: "bind-error", event: e.event }) });
	const sessionMs = +(performance.now() - sessionStart).toFixed(0);
	emit({
		phase: "child",
		index: i,
		ambient: mode,
		childCwd,
		loaderMs: loadMs,
		sessionMs,
		totalMs: loadMs + sessionMs,
		loaderMarginalMB: +(afterLoad - before).toFixed(1),
		childMarginalMB: +(pss() - before).toFixed(1),
		pss: pss(),
		extensions: loaded.extensions.length,
		extensionNames: loaded.extensions.map(({ path }) => path.split("/").slice(-1)[0]),
		errors: loaded.errors.length,
	});
}
