# CHANGELOG

## 0.1.6 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.1.5 — 2026-12-19（README 补 install/排障主题）

- README 补 install/troubleshoot 主题（plugin-review 分层体检）；无代码/行为变化；用例 17 未变。

## 0.1.4 — 2026-12-18（内部依赖改 caret 范围）

- 内部依赖改为 caret 范围（`^x.y.z`；仅在内部 API 不兼容变更时抬下限，不再精确 pin）；无代码/行为变化；用例 17 未变。

## 0.1.3 — 2026-12-18（描述/README 刷新）

- kit pin 0.6.7（无代码/行为变化）；用例 17 未变。

## 0.1.2 — 2026-12-18（capability-converge3 收口）

- repin kit 0.6.6（无代码/行为变化）；用例 17 未变。

## 0.1.1 — 2026-12-18（capability-converge2：去本地副本）

- 删除本地 `homeDir` / `agentDir` / `expandHome`，改从 `pi-plugin-kit` 0.6.5 import；README/描述口径改为「仅依赖零依赖 pi-plugin-kit」。
- 用例 17（未变）。

## 0.1.0 — 2026-12-18

- 首发：把 `takeover/allow.json` 来源闸判据收口成零依赖纯库 `pi-source-gate`（无扩展、无 `pi.extensions`、
  不进 `settings.packages`）。
- 导出面（`SOURCE_GATE_API_VERSION = 1`）：
  - 常量 `SOURCE_GATE_API_VERSION`、`UNATTENDED_SOURCES`（`mailbox`/`auto`/`handoff`）；
  - `parseAllowDocument(doc)`：fail-closed 并带 `problem` 码；成功时无 `problem` 键（精确
    `{defaultEnabled, workspaces}`）；`workspaces` 缺省 = 空表、条目 `enabled` 缺省 = `true`；
  - `allowWorkspace(allow, cwdReal)`：条目优先否则 `defaultEnabled`；调用方负责 realpath；
  - `resolveAllowFile(env, opts?)`：`PI_SPAWN_ALLOW_FILE` > `PI_TASKBOARD_ALLOW_FILE`
    （`opts.taskboardEnv === false` 关闭）> 默认 `state/auto/takeover/allow.json`；`~` 展开与 agentDir 口径同 kit；
  - `sourceAllowed(input)`：非无值守来源默认放行；无值守要 `explicitAllow` 或 allow 白名单。
- 迁移：`pi-peer-agent/src/policy.mjs`（实现改转出，保留既有导出名与类型）、
  `pi-taskboard/src/pump.mjs`（保留薄适配：剥 `problem`、内部 realpath、保留 `PI_TASKBOARD_ALLOW_FILE` 优先级）。
- 保留（有意不动）：`pi-peer-agent/src/spawn-api.mjs` 的 `resolveAllowFile`（不在本轮写面）。
- 用例 17 例（覆盖三处行为差异 + schema 非法/未知版本/空文档/缺省值/相对路径/家目录展开/来源闸）。
