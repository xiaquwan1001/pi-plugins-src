// pi-subagents 异步 run 的只读索引（status.json 契约见 docs/observability.md）。
// 目录：$PI_SUBAGENTS_TEMP_ROOT 或 /tmp/pi-subagents-<scope>/async-subagent-runs/<runId>/status.json
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export function asyncRoots() {
  const roots = [];
  const configured = process.env.PI_SUBAGENTS_TEMP_ROOT?.trim();
  if (configured) roots.push(path.join(path.resolve(configured), "async-subagent-runs"));
  let names = [];
  try { names = fs.readdirSync(os.tmpdir()); } catch { names = []; }
  for (const name of names) {
    if (!name.startsWith("pi-subagents-")) continue;
    const dir = path.join(os.tmpdir(), name, "async-subagent-runs");
    try { if (fs.statSync(dir).isDirectory()) roots.push(dir); } catch { /* ignore */ }
  }
  return [...new Set(roots)];
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return undefined; }
}

export function listAsyncRuns() {
  const runs = [];
  for (const root of asyncRoots()) {
    let names = [];
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const name of names) {
      const asyncDir = path.join(root, name);
      const status = readJson(path.join(asyncDir, "status.json"));
      if (!status || typeof status.runId !== "string") continue;
      const step0 = status.steps?.[0];
      runs.push({
        runId: status.runId,
        asyncDir,
        state: status.state,
        mode: status.mode,
        cwd: status.cwd,
        startedAt: status.startedAt,
        endedAt: status.endedAt,
        agent: step0?.agent ?? status.agent,
        model: status.resolvedModel?.model ?? status.model ?? step0?.model,
        sessionFile: status.sessionFile ?? step0?.sessionFile,
        workflowKey: status.workflowKey,
        parentWorkflowRunId: status.parentWorkflowRunId,
        steps: status.steps ?? [],
      });
    }
  }
  return runs.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

/** 按 runId 前缀 / 会话文件 / 显式 dir 定位 asyncDir。 */
export function resolveAsyncRun({ runId, sessionFile, asyncDir } = {}) {
  if (asyncDir) {
    const status = readJson(path.join(asyncDir, "status.json"));
    if (!status) throw new Error(`no status.json in '${asyncDir}'`);
    return { asyncDir, status };
  }
  const runs = listAsyncRuns();
  if (sessionFile) {
    const hit = runs.find((r) => r.sessionFile && path.resolve(r.sessionFile) === path.resolve(sessionFile))
      ?? runs.find((r) => r.steps.some((s) => s?.sessionFile && path.resolve(s.sessionFile) === path.resolve(sessionFile)));
    if (hit) return { asyncDir: hit.asyncDir, status: readJson(path.join(hit.asyncDir, "status.json")) };
  }
  if (!runId) throw new Error("needs --run <id> / --dir <asyncDir>（或 --file <session.jsonl> 能对上某个 run）");
  const hits = runs.filter((r) => r.runId === runId || r.runId.startsWith(runId));
  if (hits.length === 0) throw new Error(`no async run matching '${runId}'（已结束并回收的 run 只剩会话文件，不能 steer）`);
  if (hits.length > 1) throw new Error(`ambiguous run '${runId}': ${hits.map((h) => h.runId).join(", ")}`);
  return { asyncDir: hits[0].asyncDir, status: readJson(path.join(hits[0].asyncDir, "status.json")) };
}

export function findRunSessionFile(run) {
  return run.sessionFile ?? run.steps?.find((s) => s?.sessionFile)?.sessionFile;
}
