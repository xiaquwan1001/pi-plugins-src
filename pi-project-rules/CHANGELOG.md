# CHANGELOG

## 0.2.4 — 2026-12-23（规则面 bash 的 sed/perl 判据对齐 write-guard 0.4.5）

- `isRulesSurfaceBash` 的 sed/perl in-place 判据改为按 simple-command 段只看 sed/perl 自己的 option 段（含 `--in-place=SUFFIX`、`-e/-f` 跳值），不再把 `sed -n … | grep -i` 这类只读管道误判；保留原 4 类正例与 `.pi/rules` 确认门语义。
- 补只读 sed/perl 阴性对照与原地编辑阳性断言；用例 23→24。

## 0.2.3 — 2026-12-21（snapshot 构造去重）

- `src/snapshot.mjs` 新增内部 `buildSnapshot()` 收敛 `snapshotFromLoaded` / `currentSnapshot` 重复构造；导出与行为不变；用例 23 未变。

## 0.2.2 — 2026-12-19（engine 拆 `config`/`snapshot` 子模块）

- `src/engine.mjs`（441 行）拆出 `src/config.mjs` 与 `src/snapshot.mjs`，engine 保留原导出集（barrel 兼容）；引用调 `pi-plugin-kit`；无行为变化；用例 23 未变。


## 0.2.1 — 2026-12-19（README 补 install/排障主题）

- README 补 install/troubleshoot 主题（plugin-review 分层体检）；无代码/行为变化；用例 23 未变。

## 0.2.0 — 2026-12-19（包根 exports 对齐插件约定，破坏性）

- **破坏性**：`exports["."]` 从 `./src/engine.mjs` 改为 `./extensions/project-rules.ts`（对齐 pi 插件包根约定）；engine 库面改为显式子路径 `exports["./engine"] = "./src/engine.mjs"`；仓内无包根 import 消费方，仓外原 `import "pi-project-rules"` 须改 `import "pi-project-rules/engine"`；用例 23 未变。

## 0.1.1 — 2026-12-19（glob/sha256/canonicalJson/sessionIdOf 下沉 pi-plugin-kit）

- 本地 `globToRegExp` / `sha256` / `canonicalJson` / `sessionIdOf` 实现删除改 import kit；`**/` 统一为 `(?:[^/]+/)*` 并对反斜杠归一（`foo//bar` 空段不再匹配，登记为语义对齐）；kit 依赖下限抬到 `^0.6.8`；用例 23 未变。

## 0.1.0 — 2026-12-19

- 首发：项目自注册规则（`.pi/rules/registry.json` + 准则文档）+ 确定性引擎/CLI `project-rules`（validate / snapshot / diff / audit / selftest）。
- 扩展：`tool_call` 准则阅读门（活跃上下文全文证据，拒绝 offset/limit 截断）+ 单次 confirm（带 timeout、无 UI fail-closed）+ `.pi/rules/**` 规则面写保护 + 会话内 TAMPERED 检测。
- 单测含 ≥6 条阴控（未批准删规则、未读准则、改 doc 1 字节、截断读、无 UI、hub 超时、空夹具 SKIP）。
