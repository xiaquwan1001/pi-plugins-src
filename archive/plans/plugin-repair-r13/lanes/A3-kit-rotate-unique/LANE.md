# LANE A3：kit 增 `rotateLogUnique` + `expandHome`，消费方切过去

父计划：`/home/xuqianhui/pi-plugins/.pi/plans/plugin-repair-r13/PLAN.md`（§1 A3/§1 A4 口径 / §2 行 A3）
仓：`/home/xuqianhui/pi-plugins`。基线 `f082bb4`。**这是本批唯一会动 kit 的 lane**。

## 问题（已复核）

1. kit 的 `rotateLog` 是单代覆盖式：`stat > maxBytes ⇒ rename(file, file + ".1")`。放在**多会话同写**的全局日志上会互相覆盖（`pi-auto/src/kit/paths.ts:120-127` 的 `state/auto/audit.log` 是所有会话共用的旁路；`pi-reload-queue/extensions/pi-reload-queue.ts:48` 同理）。这正是 2026-12-07 mailbox 修过的同一事故形态：`pi-mailbox/src/log.mjs:37-85` 的「rename 到 `<file>.<pid>` + 清旧 `.1` + 按保留期 prune `.<pid>`」。
2. mailbox 那份**不能**回流 kit 再反引（`pi-mailbox/src/presence.mjs:13`：契约出口必须零 `pi-plugin-kit` 运行时依赖）⇒ 正确做法是 kit 复制一份给非契约消费方，mailbox 保留自己那份（A1 lane 会在 `src/log.mjs` 头注释记口径）。
3. 家目录/`~` 展开手抄三份：`pi-auto/src/kit/paths.ts:128`（`process.env.HOME?.trim() || os.homedir()`）、`pi-agent-handoff/extensions/pi-subagents-support.ts:59-60`（`~` 与 `<home>/.pi/agent`）、mailbox 的 `paths.mjs`（契约出口，**不动**）。

## 只许改这些文件

- `pi-plugin-kit/index.mjs`、`pi-plugin-kit/test/kit.test.mjs`、`pi-plugin-kit/README.md`、`pi-plugin-kit/CHANGELOG.md`、`pi-plugin-kit/package.json`（0.4.0 → **0.5.0**）
- `pi-auto/src/kit/paths.ts`、`pi-auto/package.json`（依赖 repin `"pi-plugin-kit": "0.5.0"`，版本 3.2.0 → **3.2.1**）
- `pi-reload-queue/extensions/pi-reload-queue.ts`、`pi-reload-queue/package.json`（repin；0.1.4 → **0.1.5**）
- `pi-agent-handoff/extensions/pi-subagents-support.ts`、`pi-agent-handoff/package.json`（repin；0.10.0 → **0.10.1**）
- 禁改：`registry.tsv`（用例数由 L0 收口统一改）、`package-lock.json`（L0 收口 `npm install` 一次改）、`pi-mailbox/**`、`scripts/**`、不跑 `npm install`

## 实现要求

1. **kit `rotateLogUnique(file, maxBytes?, keepMs?)`**：口径照 mailbox 那份（它已有测试可抄语义）：
   - `stat` 失败（文件不存在）⇒ return false，不抛；
   - `size <= maxBytes` ⇒ false；
   - `renameSync(file, `${file}.${process.pid}`)` 失败（别人刚轮转）⇒ false；
   - 成功 ⇒ 顺手 `rmSync(`${file}.1`, {force:true})`（清覆盖式残留），再 prune 掉 `mtime` 早于 `now - keepMs` 的 `.<pid>` 历史（`keepMs` 缺省 7 天，`now` 通过参数注入便于测试，别在函数里直接 `Date.now()` 当唯一时间源）；
   - 返回 boolean（`true` = 真的轮转过），**不抛**；注释里明写「与 `pi-mailbox/src/log.mjs` 同语义，那份因契约出口零 kit 依赖而保留」。
2. **kit `expandHome(p, env?)`**：`~` / `~/x` ⇒ `<home>/x`（`home` 取 `env.HOME` trim 后非空，否则 `os.homedir()`）；`~user` 不支持，原样返回；非字符串/空串原样返回；不抛。
3. 消费方：
   - `pi-auto/src/kit/paths.ts`：`audit()` 里改用 `rotateLogUnique(file, AUDIT_MAX_BYTES)`（注意 `import` 与再导出列表 `:15-28` 一起改），`home` 那行改用 `expandHome`（或 kit 的 home 口径叶子）——不许再出现 `os.homedir()`；
   - `pi-reload-queue/extensions/pi-reload-queue.ts:48`：改 `rotateLogUnique(file)`（其日志同样可能被多个 pi 进程写；注释说明为什么不是单代）；
   - `pi-agent-handoff/extensions/pi-subagents-support.ts:55-62`：`~` 展开与 `<home>/.pi/agent` 改走 kit（`expandHome` / `agentDir`），行为不变（`configured === "~"` 仍指家目录）。
4. 依赖：三包 `package.json` 的 `"pi-plugin-kit"` 改 `"0.5.0"`，各自版本按上面抬 patch；`pi-plugin-kit/package.json` 的 `description`/`files` 只在需要时改。**不要跑 `npm install`**（workspace 是软链，测试照走；lock 由 L0 收口）。

## 用例（kit 侧必须正例+失败口径；消费方至少各 1 条行为级）

- `rotateLogUnique`：未超阈值 ⇒ false 且文件在；超阈值 ⇒ true 且 `<file>.<pid>` 在、原文件不在；预置 `.<file>.1` 残留 + 别人新鲜的 `.<otherpid>` ⇒ `.1` 被清、别人的 `.<otherpid>` **仍在**；预置超保留期的 `.<pid>` ⇒ 被清（`now` 注入）；文件不存在 ⇒ false 不抛。
- `expandHome`：`"~"`、`"~/x"`、`"~user/x"`（原样）、`""`（原样）、`undefined`（原样）、`HOME` 带空白（trim）。
- 阴性控制（必须实测）：把 kit 换回 `rotateLog`（或把消费方改回单代）跑新用例 ⇒ 至少一条红；恢复全绿。

## 完成判据

```bash
cd /home/xuqianhui/pi-plugins
npm test -w pi-plugin-kit            # 35 → 35+N，0 fail（N 写进回报）
npm test -w pi-auto-unattended       # ≥140 pass
npm test -w pi-reload-queue          # ≥18 pass
npm test -w pi-agent-handoff         # ≥122 pass
npx tsc --noEmit -p tsconfig.json    # 0 error
bash .pi/plans/plugin-repair-r13/gate.sh --lane A   # A3 行 PASS
```

回报 ≤20 行：改的文件、各包用例数前后、阴性控制读数、gate 里 A3 那行、遗留风险。不要提交、不发布、不跑 `npm install`。
