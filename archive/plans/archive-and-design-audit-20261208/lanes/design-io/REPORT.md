# design-io · 第 7 轮（只读设计审计：write-guard / undo / web-search / wechat / mcp-stdio-server / kit）

范围：6 个包；口径为 **delta / 漂移 / 仍未修**；第 6 轮结论逐条标注「复核仍成立 / 已失效」。
本 lane 未改产品代码（唯一写入 = 本文件）；`npm test`/`typecheck`/`contract-check` 均为只读跑。

## 结论

- **分层成立（复核仍成立，第 6 轮 §3.1/§3.2 已落地）**：`pi-plugin-kit/index.mjs:10-12` 只 import `node:fs/os/path`（零宿主、零状态）；`pi-file-write-guard/src/config.ts:9`、`pi-session-integrity/src/{paths,proc}.mjs`、`pi-agent-handoff/src/{config,last-handoff}.ts` 都是薄层直出；6 包 src 里 `/proc/` 只剩 kit（`rg -n '/proc/' pi-file-write-guard/src pi-undo web-search pi-wechat-gateway/src mcp-stdio-server pi-plugin-kit` 仅命中 kit 与其测试）⇒ 无回流入侵。`pi-undo` 无 deps 是**正确**的（它不需要任何叶子工具）。
- **MCP 骨架真复用（复核仍成立，第 6 轮 §2.6 已失效旧结论）**：`pi-wechat-gateway/src/mcp.ts:193-201`、`web-search/mcp-server.mjs:83-92` 都只调 `serveStdio`，本地 framing/错误码/分发已删（`mcp.ts` 251→208 行）；`mcp-stdio-server/index.mjs` 371 行含 14 例自测（`node --test 'test/*.test.mjs'` pass=14）。
- **退出码契约对得上（复核仍成立）**：`pi-wechat-gateway/src/main.ts:50-60` 六码命名常量；`run` 路径只可能返 3（`:515`）、78（`:519`）、1（`:571-572` crash）⇒ 单元 `RestartPreventExitStatus=3 78` 正好覆盖；4（EXIT_ENV）只在 CLI 的 `install`/`lifecycle`（`:264,:270`）可达，不进单元 = 正确而非遗漏。
- **仍成立的门**：`node pi-mailbox/bin/contract-check.mjs` → `pass=20 fail=0`，其中 C18 真读 `node_modules/@earendil-works/pi-mcp/dist/protocol/types.js` 并逐字对拍两处版本常量、C19 用假包根渲染模板（非跳过）；`npm test -w pi-file-write-guard` 71/71、`-w web-search` 45/45、`-w pi-wechat-gateway` 84/83(1 skip)、`-w pi-undo-stack` 14/14、`-w pi-plugin-kit` 10/10。
- **undo 边界复核仍成立**：宿主源码复核一致（`agent-session.js:92-100` user→`parentId`、`:3417-3420` no-op 条件、`:3523` `newLeafId===null` 走 `resetLeaf`）；`pi-undo` 已无 `as unknown as`，仅剩 `extensions/undo.ts:138` 的 `SHORTCUT as never`（快捷键类型缺口，非 session 越界）；README 对「/undo = 原生 /tree 快捷入口、首条消息由宿主回根、不 redo/不回滚文件」的表述与代码一致。
- **仍是两份实现（第 6 轮 §2.7/§3.1 只做了一半）**：`pi-mailbox/src/log.mjs:16,37` 自带 `LOG_MAX_BYTES=2MiB` + `rotateLog`，与 `pi-plugin-kit/index.mjs:70` 的 `DEFAULT_LOG_MAX_BYTES` 靠注释手工同值（`index.mjs:69`），`pi-auto/src/kit/paths.ts:66-67` 又抄一份 `AUDIT_MAX_BYTES`；`pi-wechat-gateway/src/state-file.ts:24-29` 自写 `writeStateJson`（0700/0600）而 kit 的写不支持 mode ⇒ `registry.tsv:55`「各包只留薄层」与事实不符。
- **write-guard 已知漏判 1 条（README 承诺 > 代码）**：`readGateTools` 加 `"edit"` 只多启用 `modified_since_read`（`extensions/write-guard.ts:229` 的 `readGatesApply`），而 `not_read` 被硬编码为 `isWrite`（`:275`）⇒ README:100 / README.zh-CN.md:66 承诺的「strict behaviour」少一半，且无用例覆盖（`test/config.test.ts:59` 只断言数组值）。
- **web-search 外部面合规**：curl 一律 `--max-time` + 执行器 `timeout`+`SIGTERM`（`client.ts:126-136`、`bin/exec.mjs:26-40`）；spawn 不覆盖 env ⇒ 默认代理 env 继承（规则 1），browserfetch 另把 `HTTPS_PROXY/NO_PROXY` 注入 profile（`bin/browserfetch.mjs:106-121`）+ `hardTimer` 与 `SIGKILL` 清理（`:145,134`）。

## 逐项台账

| 问题 | 证据 path:line | 级 | 建议 | 验收命令 |
|---|---|---|---|---|
| C19 只核模板，不核**已装单元**：本机单元仍带退役键 `Environment=PI_WECHAT_DELIVER=queue`，模板无此键（第 6 轮 §4「缺失」只修一半） | `pi-mailbox/bin/contract-check.mjs:861-900`（模板侧）；`~/.config/systemd/user/pi-wechat-gateway.service` 第 34 行 vs `pi-wechat-gateway/systemd/pi-wechat-gateway.service` 无该键 | P1 | C19 增一条非硬门告警：已装单元的 `Environment=` 键 ⊇ 模板键，且不得含 `config.ts:62-70` 已退役键；同时把退役键从本机单元删掉 | `grep -c PI_WECHAT_DELIVER ~/.config/systemd/user/pi-wechat-gateway.service` = 0；`node pi-mailbox/bin/contract-check.mjs` |
| `readGateTools: ["edit"]` 不启用 `not_read`（README 承诺差集） | `pi-file-write-guard/extensions/write-guard.ts:275`（`isWrite &&`）vs `README.md:100`、`README.zh-CN.md:66` | P1 | 二选一：①`:275` 改 `readGatesApply &&`（与 `:276` 同口径）；②README 改为「edit 只加 modified_since_read」。推荐 ① + 一条用例 | `rg -n 'notReadOn = ' pi-file-write-guard/extensions/write-guard.ts`；`npm test -w pi-file-write-guard` |
| kit 原子写用固定 `<file>.tmp`，跨进程同名可互踩（wechat 自己那份反而更严） | `pi-plugin-kit/index.mjs:52` vs `pi-wechat-gateway/src/state-file.ts:27`（`${file}.${pid}.tmp`） | P2 | kit 改 `${file}.${process.pid}.tmp`（失败清理同改），必要时加 `mode` 选项再由 wechat 迁入 kit | `npm test -w pi-plugin-kit`（补一条两进程同写断言）；`rg -n 'file}\.tmp' pi-plugin-kit/index.mjs` 空 |
| 日志轮转仍是三处实现：mailbox 自带 + kit + pi-auto 常量抄写 | `pi-mailbox/src/log.mjs:16,37`、`pi-plugin-kit/index.mjs:70`、`pi-auto/src/kit/paths.ts:66` | P2 | mailbox `log.mjs` 改 re-export kit（保留自身 `LOG_MAX_BYTES` 名字以不破 `./contract`），`pi-auto` 删 `AUDIT_MAX_BYTES` 直接用默认值 | `rg -n 'export function rotateLog' pi-mailbox/src/log.mjs` 空；`npm test -w pi-mailbox` |
| web-search 的 `.env` 读全量→写全量非原子（进程中途死 = 用户 API key 文件被截断） | `web-search/config.ts:517-540`（`writeFileSync(path, …, {mode:0o600})`） | P2 | 改 0600 tmp + rename（同 `state-file.ts` 手法） | `rg -n 'tmp' web-search/config.ts`；`npm test -w web-search` |
| 写守卫 README 自相矛盾：截图段写 44 条用例，实为 71 | `pi-file-write-guard/README.md:7` vs `:146` 与 `npm test -w pi-file-write-guard` 的 `tests 71` | P2 | 截图段改「71 条用例全绿」 | `rg -n '44 条用例' pi-file-write-guard/README.md` 空 |
| MCP 错误码表只靠「人工一致」，C18 不核它 | `mcp-stdio-server/index.mjs:22-31`（注释自称人工一致）；`contract-check.mjs:809-848` 只比版本 | P2 | C18 扩一段：读 `pi-mcp/dist/protocol/jsonrpc.js` 的 `JSON_RPC_ERROR_CODES`，逐键比值与骨架常量 | `node pi-mailbox/bin/contract-check.mjs` 输出含 `JSON_RPC_ERROR_CODES` |
| 7 个 provider 里 5 处 auth/requirement 三元组重复（不算过度抽象，只是没收口） | `web-search/providers.ts:154-155,194-195,235-236,282-283,357-360`；`curlPost` 10 处但 body 各异；`docs/capabilities/requiresKey/bypass` 全被消费（`client.ts:254-272`、`tools.ts:218`） | P2 | 加 `apiKeyProvider({id,label,env,header})` 工厂只收 auth/requirement/redact；需要真实凭据的分支保持原样，不要合并 body | `rg -c 'configured: \(rt\)' web-search/providers.ts` 由 5 降到 ≤2；`npm test -w web-search` |
| write-guard 仍有 undo 已删掉的同类类型逃逸（`getBranch()` 双重断言） | `pi-file-write-guard/extensions/write-guard.ts:183`（对照 `pi-undo` 的处理方式 `extensions/undo.ts:36-44`） | P2 | 按 undo 的做法把 `replayReadState` 形参收成最小结构（`src/replay.ts:17-22` 已有 `SessionEntryLike`），删断言 | `rg -n 'as unknown as' pi-file-write-guard/extensions pi-file-write-guard/src` 空；`npm run typecheck -w pi-file-write-guard` |
| 无需拆分：>800 行文件在本 lane 不存在（最大 `pi-wechat-gateway/src/main.ts` 591、`web-search/config.ts` 570） | `find … \| xargs wc -l`（main.ts 591 / config.ts 570 / providers.ts 513 / gateway.ts 395）；`main.ts` 职责已是「CLI 装配 + 渲染单元 + crash 兜底」而渲染/自检已成纯函数（`:223,233,242`） | P2 | 不拆。main.ts 值得做的下一步只是把 `HELP`/`flagNum` 这类纯文本工具挪去 `src/cli-text.ts`（可选，收益低） | `wc -l pi-wechat-gateway/src/main.ts` |

## 建议动作

- **P1-a（C19 扩到已装单元 + 清退役键）**：先手工删本机单元的 `PI_WECHAT_DELIVER=queue`（该键 `config.ts:62-70` 已声明失效），再给 C19 加「已装 ⊇ 模板」告警。
  验收：`grep -c PI_WECHAT_DELIVER ~/.config/systemd/user/pi-wechat-gateway.service` → 0；`node pi-mailbox/bin/contract-check.mjs` → `pass=21 fail=0`；阴性控制：模板加一个键、不重跑 install，新判据须红。
- **P1-b（write-guard `not_read` 与 `readGateTools` 对齐）**：`:275` 换成 `readGatesApply`，补用例「`readGateTools:["write","edit"]` ⇒ 未读就 edit 全量覆盖被 `not_read` 拦」。
  验收：`npm test -w pi-file-write-guard`（71→72，全绿）；`rg -n 'notReadOn = ' pi-file-write-guard/extensions/write-guard.ts` 显示 `readGatesApply`。
- **P2-a（kit 原子写 pid 化）**：`index.mjs:52` 加 pid 后缀，失败清理同步；wechat 若愿迁入再给 kit 加 `mode` 选项。
  验收：`npm test -w pi-plugin-kit`；`rg -n 'file}\.tmp' pi-plugin-kit/index.mjs` 空；`npm test -w pi-wechat-gateway` 84/84。
- **P2-b（轮转收口到 kit）**：mailbox `log.mjs` re-export kit、`pi-auto` 删 `AUDIT_MAX_BYTES`。
  验收：`rg -n 'export function rotateLog' pi-mailbox/src/log.mjs` 空；`npm test -w pi-mailbox` + `npm test -w pi-auto`。
- **P2-c（文档/门小修）**：README:7 改 71；C18 加错误码对拍；`web-search/config.ts` 的 `.env` 改 tmp+rename。
  验收：`rg -n '44 条用例' pi-file-write-guard/README.md` 空；`node pi-mailbox/bin/contract-check.mjs` 输出含 `JSON_RPC_ERROR_CODES`；`npm test -w web-search`。

## 未核实

- 真机 TUI 行为（`/undo` 首条消息后的上下文清空、write-guard 的 `notify` 渲染）：本机无 API 凭据，只做了宿主源码复核 + 假 SessionManager 用例。
- `mcp-stdio-server` 未发 npm：wechat/web-search 的「安装态」用例走的是工作区链接/解包降级路径，真实 `npm i -g` 面未验（`pi-wechat-gateway/test/npm-install.test.mjs:60-67`）。
- 已装 systemd 单元与模板的完整 diff 只核了 `Environment`/`ExecStart` 两处；`journalctl` 侧的实际退出码分布未取（不做 `systemctl` 状态改动）。
- 远端归档面（gh/npm）不在本 lane，未取。
