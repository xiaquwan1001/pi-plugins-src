// 观察 dispose 入口而非仅观察磁盘：重复释放也可能得到相同的最终状态。
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { getSharedWaker, getWaitingUnit, hasSessionStartOwner } from "pi-auto-core";
import { readJobs } from "../../pi-auto-bg/src/store.ts";
import { readTimers } from "../../pi-auto-timer/src/store.ts";
import { createHost, waitFor } from "./helpers.mjs";

for (const loadOrder of [["auto", "timer", "bg"], ["timer", "bg", "auto"], ["timer", "bg"], ["timer"], ["bg"]]) {
  test(`session_shutdown: ${loadOrder.join(" → ")} 每个等待件只释放一次`, async (t) => {
    const h = createHost({ loadOrder });
    try {
      await h.boot({ reason: "startup" });
      const calls = {};
      for (const kind of loadOrder.filter(k => k !== "auto")) {
        calls[kind] = t.mock.method(getWaitingUnit(kind), "dispose").mock;
      }
      await h.shutdown("quit");
      const counts = Object.fromEntries(Object.entries(calls).map(([k, spy]) => [k, spy.callCount()]));
      assert.deepEqual(counts, Object.fromEntries(Object.keys(calls).map(k => [k, 1])));
      assert.equal(getWaitingUnit("timer"), undefined);
      assert.equal(getWaitingUnit("bg"), undefined);
      assert.equal(getSharedWaker(), undefined);
      assert.equal(hasSessionStartOwner(), false);
    } finally {
      // cleanup 也会模拟 quit，它不属于上面计数的那一次事件。
      t.mock.restoreAll();
      h.cleanup();
    }
  });
}

for (const reason of ["quit", "reload", "new", "fork", "resume"]) {
  test(`session_shutdown(${reason}) 按原因清理 timer，保留后台命令及其索引`, async () => {
    const h = createHost({ cwd: tmpdir() });
    try {
      await h.boot({ reason: "startup" });
      await h.callTool("auto_timer", { action: "set", after: "10m", note: "later" });
      const before = readTimers();
      assert.equal(before.length, 1);
      const bg = getWaitingUnit("bg");
      // 退出后才允许任务结束，不靠 sleep 猜测进程与 shutdown 的先后。
      const command = 'for i in {1..200}; do test -f "$PI_CODING_AGENT_DIR/release" && exit 23; sleep 0.01; done; exit 24';
      const { details: { job } } = await h.callTool("auto_bg", { action: "run", command });
      assert.ok(job);
      assert.equal(existsSync(job.rcFile), false);
      await h.shutdown(reason);
      assert.deepEqual(readTimers(), reason === "quit" ? [] : before);
      assert.equal(bg.dropWaiting().stopped, false, "shutdown 已撤销轮询");
      writeFileSync(join(h.dir, "release"), "");
      assert.ok(await waitFor(() => existsSync(job.rcFile) && readFileSync(job.rcFile, "utf8") === "23"), "命令仍能自行结束");
      assert.deepEqual(readJobs().map(j => j.id), [job.id]);
      assert.deepEqual(h.woken(), []);
    } finally {
      h.cleanup();
    }
  });
}
