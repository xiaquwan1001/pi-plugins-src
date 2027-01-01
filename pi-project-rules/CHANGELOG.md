# CHANGELOG

## 0.2.9 — 2027-01-01

- `src/engine.mjs#isRulesSurfaceBash` 改为直接导入 `pi-bash-guard` 导出的 `maskQuoted`，删除本包重复实现；规则面 bash 的嵌套 shell 回退与其他策略语义保持不变。
- `package.json` 声明 `pi-bash-guard >=0.1.3`：首个保持 heredoc 终止行等长和后续命令偏移的版本，避免回退 0.2.8 的修复。
- 新增正向回归：共享掩码保持 heredoc 命令长度/偏移，并继续识别终止行后的真实规则面改写；用例 26 → 27。

## 0.2.8 — 2026-12-29（heredoc 遮蔽保持等长/偏移）

- 内部 `maskShellQuoted` 同样按行推进、终止行补空格并保留换行，保证掩码等长与偏移对齐；新增回归用例（终止行后命令仍命中、引号内不误报）。用例 25 → 26。

## 0.2.7 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.2.6 — 2026-12-24（gate.mjs onToolCall 拆命名 helper）

- `src/gate.mjs` 的 `onToolCall` 拆出 `checkTamper` / `handleRulesSurface` / `handleReadGate` / `handleConfirm` 四个命名 helper（174→45 行），删除空钩子接线；行为不变，用例 25 未变（同步删一条冗余断言）。

## 0.2.5 — 2026-12-24（规则面 bash 引号遮蔽 + 重复常量/空钩子清理）

- `src/engine.mjs#isRulesSurfaceBash` 增加与 pi-bash-guard 同口径的引号/heredoc 遮蔽（`maskShellQuoted`），路径提及仍看原命令，变异判据改看遮蔽后命令：引号内 `.pi/rules`+变异字样不再误判，引号外变异仍命中；嵌套壳（`bash -c`/`sh -c`/`eval`）回退原串扫描防绕过。
- 删 `src/snapshot.mjs` 无消费者的重复 `DEFAULT_CONFIRM_TIMEOUT_MS`；删 `extensions/project-rules.ts` 空 `session_tree`/`session_compact` 钩子接线（`gate.mjs` 类方法保留供测试/接口）；用例 24→25。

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
