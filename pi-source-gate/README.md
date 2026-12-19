# pi-source-gate

**`takeover/allow.json` 来源闸判据的唯一实现面（L1 库）**：把「allow.json 文档解析、工作区白名单匹配、
allow 文件路径解析、无值守来源放行」收口成一个纯函数库。

本包只有库面：无 `extensions/`、无 `pi.extensions`、不注册 tool / command / 事件、不进 `settings.packages`。
仅依赖零 runtime 依赖的 `pi-plugin-kit`、无 `@earendil-works/*` 导入，纯 `.mjs` + 手写 `.d.mts`。

## 安装

作为本仓 workspace 的库依赖使用（不进 `settings.packages`，不单独安装）：

```bash
npm install -w <consumer-package>
```

## 用法

```js
import {
  parseAllowDocument,
  allowWorkspace,
  resolveAllowFile,
  sourceAllowed,
} from "pi-source-gate";

const allow = parseAllowDocument(doc); // 失败：{defaultEnabled:false, workspaces:{}, problem:"allow-version"}
const cwdReal = fs.realpathSync(cwd);  // 调用方负责 realpath
if (sourceAllowed({ source: "auto", allow, cwdReal })) {
  // 放行
}
const file = resolveAllowFile(process.env); // PI_SPAWN_ALLOW_FILE > PI_TASKBOARD_ALLOW_FILE > 默认
```

## 导出面（`SOURCE_GATE_API_VERSION = 1`）

- 常量：`SOURCE_GATE_API_VERSION = 1`、`UNATTENDED_SOURCES = ["mailbox", "auto", "handoff"]`。
- `parseAllowDocument(doc)`：与迁移前 `pi-peer-agent/src/policy.mjs` 行为一致；返回
  `{ defaultEnabled, workspaces }`，坏文档 fail-closed 并带 `problem` 码
  （`allow-not-object` / `allow-version` / `allow-default-not-bool` / `allow-workspaces-not-list` /
  `allow-entry-not-object` / `allow-entry-path` / `allow-entry-enabled`）。**成功时不带 `problem` 键**
  （`assert.deepEqual(parseAllowDocument({version:1,defaultEnabled:false}), {defaultEnabled:false,workspaces:{}})`）。
  `workspaces` 缺省等价于空表（合法）；条目 `enabled` 缺省等价于 `true`；路径按原串作键（不做 realpath/规范化）。
- `allowWorkspace(allow, cwdReal)`：条目优先，否则 `defaultEnabled`；空 cwd 返回 `false`。
  **调用方负责 realpath**（本库不碰文件系统）。
- `resolveAllowFile(env = process.env, opts = {})`：返回路径字符串（总是有值）。
  - 显式：`PI_SPAWN_ALLOW_FILE`（trim 后非空）> `PI_TASKBOARD_ALLOW_FILE`（trim 后非空；
    `opts.taskboardEnv === false` 关闭）→ 显式值先 trim 再做 `~` / `~/x` 展开（`env.HOME` trim 后非空，
    否则 `os.homedir()`；`~user` 与相对路径原样保留）；
  - 默认：`<PI_AUTO_AGENT_STATE>/takeover/allow.json`，其中 `PI_AUTO_AGENT_STATE` 未设时为
    `<agentDir>/state/auto/takeover/allow.json`（`agentDir` = `PI_CODING_AGENT_DIR`（trim 后非空）
    或 `<home>/.pi/agent`）。
- `sourceAllowed(input)`：`source` 不在 `UNATTENDED_SOURCES`（`tool`/`cli` 等）一律放行；
  无值守来源需 `explicitAllow === true` 或 `allowWorkspace(allow, cwdReal)`。

## 迁移关系

- `pi-peer-agent/src/policy.mjs`：`parseAllowDocument` / `allowWorkspace` / `sourceAllowed` / `UNATTENDED_SOURCES`
  改为从本库转出（保留 `SOURCES`/`REASONS`/`evaluateSpawn` 等原导出名）。
- `pi-taskboard/src/pump.mjs`：保留薄适配 —— `parseAllowDocument` 剥掉 `problem` 保持 `{defaultEnabled, workspaces}`
  精确形状；`workspaceAllowed(allow, cwd)` 内部 `fs.realpathSync`（失败保留原串）后委托 `allowWorkspace`；
  `resolveAllowFile` 保留 `PI_TASKBOARD_ALLOW_FILE` 优先级。

## 排障 / 已知限制

- `parseAllowDocument` 返回 `problem`：坏文档 fail-closed（`defaultEnabled:false`、`workspaces:{}`），按 `problem` 码（`allow-version` / `allow-entry-path` 等）修 allow.json；成功结果不带 `problem` 键。
- 工作区匹配不上：`allowWorkspace` / `sourceAllowed` 不做 realpath，`cwdReal` 必须由调用方先 `fs.realpathSync`，并与 allow.json 里的 `path` 逐字比较。
- 无值守来源被挡：`source` ∈ `UNATTENDED_SOURCES`（`mailbox`/`auto`/`handoff`）时需 `explicitAllow === true` 或条目/`defaultEnabled` 开启；`tool`/`cli` 一律放行。
- allow 文件路径不符预期：优先级 `PI_SPAWN_ALLOW_FILE` > `PI_TASKBOARD_ALLOW_FILE`（`opts.taskboardEnv === false` 关闭）> `<PI_AUTO_AGENT_STATE>/takeover/allow.json` > `<agentDir>/state/auto/takeover/allow.json`。
