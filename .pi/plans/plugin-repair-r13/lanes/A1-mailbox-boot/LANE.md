# LANE A1：mailbox boot 判据单源

父计划：`/home/xuqianhui/pi-plugins/.pi/plans/plugin-repair-r13/PLAN.md`（§1 A1 / §2 行 A1）
仓：`/home/xuqianhui/pi-plugins`（monorepo）。基线 `f082bb4`，工作树干净。

## 问题（已复核，不是推测）

`pi-mailbox/index.ts:242-250` 的 presence 写侧仍手抄 boot 判据：

```ts
boot: Boolean(process.env.PI_BOOT_SESSION_ID || process.env.PI_GUARD_DIR || process.env.PI_RUN_DIR || process.env.PI_HUB_BOOT === "1"),
bootSession: process.env.PI_BOOT_SESSION_ID ?? (process.env.PI_HUB_BOOT === "1" ? "hub-boot" : null),
```

两处偏离 `pi-plugin-kit` 的 `bootMarker(env)`（`pi-plugin-kit/index.mjs:264`，本轮已 0.4.0 在依赖里）：

1. 缺 `PI_AUTO_SESSION_ID`（kit 的 `BOOT_ENV` 五个名字，mailbox 只认四个）；
2. 不 trim：`PI_BOOT_SESSION_ID=""` / `"  "` 会被当成有值（kit 口径是空白 = 没写，`bootSession` 不得在 `boot:false` 时给值）。

## 只许改这些文件

- `pi-mailbox/index.ts`（把两行改成 `const marker = bootMarker(process.env)` + 解构；注释写「口径在 kit」）
- `pi-mailbox/test/presence.test.mjs` 或新 `pi-mailbox/test/boot-marker.test.mjs`（二选一，别改别的测试）
- `pi-mailbox/src/log.mjs` **仅头注释**：记一句「本文件的唯一名轮转不进 kit：`contract.mjs` 出口必须零 `pi-plugin-kit` 运行时依赖（见 `presence.mjs:13` 同口径），kit 的 `rotateLogUnique` 只服务非契约消费方」
- `pi-mailbox/contract.md`（若 presence 字段说明需要补一句「boot 由 kit bootMarker 决定」）
- `pi-mailbox/CHANGELOG.md`（0.10.0 的 Unreleased/未发布段下加一行）
- 禁改：`registry.tsv`、`package-lock.json`、`pi-plugin-kit/**`（A3 lane 在改）、`scripts/**`（A2 lane 在改）

## 用例（必须 4 正 + 1 阴性控制，且能真跑）

按现有 `pi-mailbox/test/presence.test.mjs` / `addressing-label.test.mjs` 的 harness 方式（`await import("../index.ts?t=…")` + 假 ctx）驱动 presence 写侧：

1. `PI_AUTO_SESSION_ID="auto-1"` ⇒ `boot=true`，`bootSession=null`；
2. `PI_BOOT_SESSION_ID="  boot-7  "` ⇒ `boot=true`，`bootSession="boot-7"`（trim）；
3. `PI_BOOT_SESSION_ID=""` 且 `PI_HUB_BOOT=""`（环境隔离，别继承宿主 env）⇒ `boot=false`，`bootSession=null`；
4. `PI_HUB_BOOT="1"` ⇒ `boot=true`，`bootSession="hub-boot"`；`PI_HUB_BOOT="true"` ⇒ 两个都空（阴性控制：只有 `"1"` 是开关位）。

**阴性控制（必须实测并在回报里写读数）**：把这 5 条用例拿 `git stash` 回旧实现跑一遍 ⇒ 至少第 1、2、3 条红（例如 `boot` 期望 true 得 false / bootSession 期望 null 得 ""），恢复后全绿。

## 完成判据

```bash
cd /home/xuqianhui/pi-plugins
npm test -w pi-mailbox                     # ≥119 pass，0 fail；用例总数写进回报
node pi-mailbox/bin/contract-check.mjs     # SUMMARY pass=28 fail=0
bash .pi/plans/plugin-repair-r13/gate.sh --lane A   # 只要求 A1 行 PASS（A2/A3 由别的 lane 负责，可能仍红）
```

回报 ≤20 行：改的文件、用例总数前后、阴性控制读数、gate 里 A1 那行、遗留风险。**不要**自己提交、不要升版本、不要跑 `npm install`。
