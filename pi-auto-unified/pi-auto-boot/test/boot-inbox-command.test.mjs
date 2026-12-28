// `/boot-inbox` TUI 命令：status / set / clear / pointers 与确认闸、路径闸。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runBootInboxCommand } from "../src/commands/boot-inbox.ts";

function tmp(prefix = "pi-boot-inbox-cmd-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeHost({ confirm = async () => true, input = async () => undefined, ui = true } = {}) {
  const dir = fs.realpathSync(tmp());
  const state = tmp("pi-boot-inbox-state-");
  const notifies = [];
  const confirms = [];
  const inputs = [];
  const ctx = {
    cwd: dir,
    ...(ui
      ? {
          ui: {
            notify: (message, level) => notifies.push({ message, level }),
            confirm: async (title, message) => {
              confirms.push({ title, message });
              return await confirm(title, message);
            },
            input: async (title, placeholder) => {
              inputs.push({ title, placeholder });
              return await input(title, placeholder);
            },
          },
        }
      : {}),
  };
  const deps = { autoStateRoot: path.join(state, "auto") };
  const run = (args) => runBootInboxCommand(args, ctx, deps);
  const cleanup = () => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  };
  return { dir, ctx, notifies, confirms, inputs, run, cleanup, autoStateRoot: deps.autoStateRoot };
}

test("/boot-inbox：status / pointers 只读展示，不创建 .pi/boot", async () => {
  const h = makeHost();
  try {
    await h.run("");
    assert.equal(h.notifies.length, 1);
    assert.match(h.notifies[0].message, /状态：none/);
    assert.match(h.notifies[0].message, /pointers（只读）/);
    assert.equal(fs.existsSync(path.join(h.dir, ".pi")), false, "status 不创建 .pi");

    await h.run("pointers");
    assert.equal(h.notifies.length, 2);
    assert.match(h.notifies[1].message, /pointers（只读）/);
    assert.equal(h.confirms.length, 0, "只读子命令不弹确认");
  } finally {
    h.cleanup();
  }
});

test("/boot-inbox set：确认后写入 INBOX，刷新 mtime 与备份；show 反映 pending", async () => {
  const h = makeHost();
  try {
    await h.run("set 今天先做 A");
    assert.equal(h.confirms.length, 1, "写前必须确认");
    assert.match(h.confirms[0].message, /今天先做 A/);
    const inbox = path.join(h.dir, ".pi", "boot", "INBOX.md");
    assert.equal(fs.readFileSync(inbox, "utf8"), "今天先做 A");

    await h.run("set 第二版");
    assert.equal(fs.readFileSync(inbox, "utf8"), "第二版");
    const backups = fs.readdirSync(path.join(h.dir, ".pi", "boot")).filter((n) => n.includes(".bak-"));
    assert.equal(backups.length, 1, "覆盖前留备份");
    assert.equal(fs.readFileSync(path.join(h.dir, ".pi", "boot", backups[0]), "utf8"), "今天先做 A");

    await h.run("status");
    const last = h.notifies[h.notifies.length - 1].message;
    assert.match(last, /状态：pending/);
    assert.match(last, /第二版/);
    assert.match(last, /pointers/);
  } finally {
    h.cleanup();
  }
});

test("/boot-inbox set 无参数：走 ctx.ui.input；取消或空内容不写盘", async () => {
  const cancelled = makeHost({ input: async () => undefined });
  try {
    await cancelled.run("set");
    assert.equal(cancelled.inputs.length, 1);
    assert.equal(fs.existsSync(path.join(cancelled.dir, ".pi")), false);
    assert.match(cancelled.notifies.at(-1).message, /已取消/);
  } finally {
    cancelled.cleanup();
  }

  const entered = makeHost({ input: async () => "从输入框来" });
  try {
    await entered.run("set");
    assert.equal(fs.readFileSync(path.join(entered.dir, ".pi", "boot", "INBOX.md"), "utf8"), "从输入框来");
    assert.equal(entered.confirms.length, 1);
  } finally {
    entered.cleanup();
  }
});

test("/boot-inbox：confirm 拒绝 / 不可用 / ui 缺失均 fail-closed 不写盘", async () => {
  for (const [label, host] of [
    ["拒绝", makeHost({ confirm: async () => false })],
    ["不可用", makeHost({ ui: false })],
  ]) {
    try {
      await host.run("set 不应写入");
      assert.equal(fs.existsSync(path.join(host.dir, ".pi", "boot", "INBOX.md")), false, `${label} 不写盘`);
      if (label === "拒绝") assert.equal(host.notifies.at(-1).level, "info");
    } finally {
      host.cleanup();
    }
  }
  // confirm 存在但缺失（显式 undefined）也算不可用
  const h = makeHost();
  try {
    h.ctx.ui.confirm = undefined;
    await h.run("set 不应写入");
    assert.equal(fs.existsSync(path.join(h.dir, ".pi", "boot", "INBOX.md")), false);
    assert.equal(h.notifies.at(-1).level, "error");
    assert.match(h.notifies.at(-1).message, /不支持交互确认/);
  } finally {
    h.cleanup();
  }
});

test("/boot-inbox clear：确认后写入空内容（保留文件），pointers 不受影响", async () => {
  const h = makeHost();
  try {
    await h.run("set 待清除");
    await h.run("clear");
    assert.equal(h.confirms.length, 2);
    const inbox = path.join(h.dir, ".pi", "boot", "INBOX.md");
    assert.equal(fs.existsSync(inbox), true);
    assert.equal(fs.readFileSync(inbox, "utf8"), "");
    assert.match(h.notifies.at(-1).message, /已清空/);
  } finally {
    h.cleanup();
  }
});

test("/boot-inbox：未知子命令报用法；symlink 路径闸错误透传为错误通知", async () => {
  const h = makeHost();
  const outside = tmp("pi-boot-inbox-outside-");
  try {
    await h.run("bogus");
    assert.match(h.notifies.at(-1).message, /未知子命令/);
    assert.equal(h.notifies.at(-1).level, "error");

    fs.symlinkSync(outside, path.join(h.dir, ".pi"));
    await h.run("set 越界");
    assert.equal(h.confirms.length, 1, "确认后由 contract 路径闸拒绝写入");
    assert.match(h.notifies.at(-1).message, /path_not_allowed|失败/);
    assert.equal(h.notifies.at(-1).level, "error");
    assert.equal(fs.existsSync(path.join(outside, "boot", "INBOX.md")), false);
  } finally {
    h.cleanup();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
