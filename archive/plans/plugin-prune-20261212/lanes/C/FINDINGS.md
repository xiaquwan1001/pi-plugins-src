# lane C — 逐包裁剪判定（父会话代跑：lane 子代理三次 502，未产出）

## 逐包判定

| 包 | 代码行 | 判定 | 一句话理由 | 证据 |
|---|---|---|---|---|
| web-search | 2816 | **trim** | 扩展已在 settings，MCP 又暴露同 3 个工具（子代理面还第三份）⇒ 删 mcp.json 条目即可，代码零改动 | `~/.pi/agent/settings.json:12`、`~/.pi/agent/mcp.json:11`、`web-search/index.ts:73`、`~/.pi/agent/settings.json:73` |
| pi-hub-status | 184 | **retire（从插件台账）** | 本机未安装、只有一个只读 `/hub`；hub 服务在跑但没人用这个命令 | `pi-hub-status/extensions/pi-hub-status.ts:46`、`registry.tsv` pi-hub-status 行 |
| pi-reload-queue | 317 | **keep（边界收口）** | 合并进 pi-auto 会让 4.5k 行的 auto 再吃下 settle 派发、把「顺序依赖」藏进同包；不如保留独立包 + 删掉对 pi-auto 语义的硬编码 | `pi-reload-queue/extensions/pi-reload-queue.ts:37,127,164`、`pi-auto/extensions/pi-auto.ts:81` |
| context-meter | 188 | **keep** | 阈值/读数已单 owner（只测不催），改动会破坏 2026-12-08 的口径裁定 | `context-meter/extensions/pi-context-readout.ts:24`、`pi-auto/src/policy/handoff-policy.ts:9` |
| pi-undo | 238 | **keep** | 用户裁定 /undo 要快过 /tree；且不碰 SessionManager 写接口（边界干净） | `pi-undo/extensions/undo.ts:10-12,127` |
| pi-agent-handoff | 2228 | **keep** | 与 pi-auto 的边界是本仓最好的样板（provider 符号 + version 1 + 测试） | `pi-agent-handoff/extensions/pi-agent-handoff.ts:171,242`、`pi-auto/src/units/session/handoff-bridge.ts:24` |
| pi-auto | 4517 | **keep + 已修** | 会话内唯一自动化 owner；本轮补了 `session_tree` 重置 | `pi-auto/extensions/pi-auto.ts:99`、`pi-auto/test/pi-auto.test.mjs`（用例 149） |
| pi-file-write-guard | 1491 | **keep** | 文件内容守卫，与 session-integrity（会话文件写权）职责不重叠 | `pi-file-write-guard/extensions/write-guard.ts:199,312`、`pi-session-integrity/src/guard.mjs:396` |
| pi-session-integrity | 2312 | **trim（内部副本）** | 自身逻辑保留；`proc.mjs` 的 pidAlive/procStart 是 kit 的纯副本 | `pi-session-integrity/src/proc.mjs:12,36`、`pi-plugin-kit/index.mjs:210,269` |
| pi-mailbox | 2036 | **keep** | 跨进程投递单 owner；presence 的 pidAlive 属有注释的合法例外 | `pi-mailbox/src/presence.mjs:11-13,46` |
| pi-wechat-gateway | 2412 | **keep + 修漂移** | 入站落点已单 owner（queue）；但 slug「与 pi-auto 同源」的对拍已永久 skip | `pi-wechat-gateway/src/deliver.ts:7`、`pi-wechat-gateway/src/slug.ts:2-4`、`pi-wechat-gateway/test/router.test.mjs:66` |
| pi-plugin-kit | 622 | **keep（提权为唯一原语源）** | 8 包都已依赖；问题是 15 个公开函数里 7 个被本地重写 | `pi-plugin-kit/index.mjs:21,49,63,84,113,150,210,269` |
| mcp-stdio-server | 202 | **keep** | wechat/web-search 两个 MCP 共用骨架，删了就各写一份协议 | `mcp-stdio-server/index.mjs:53` |

## 精简建议（按收益排序）

1. **[删] 去掉 `~/.pi/agent/mcp.json` 的 `web-search` 条目**（`mcp.json:11`）。收益：主会话每轮少 3 个 tool schema、少一个常驻 MCP 子进程；子代理面本来就有（`settings.json:73`）。代价：外部 MCP 客户端要自己配。验收：新会话工具表里只剩 `web_search/web_fetch/web_providers`（无 `mcp__web_search__*`）；`npm test -w web-search` 49 用例绿；跑一次真实搜索。
2. **[删] pi-hub-status 从插件台账退役**：`registry.tsv` 的 group 改「仅参考」，README 不计数；保留目录与 npm 包（hub 在用，偶尔 `pi -e` 即可）。验收：`pi-plugins doctor` 不再把它算插件；`grep -c pi-hub-status settings.json` = 0（现状已是 0）。
3. **[修] slug 跨包假同源**：`pi-wechat-gateway/src/slug.ts:2-4` 改写注释（slug 已独属 gateway：pi-auto 2.0 删了 tmux/retired），并删掉 `pi-wechat-gateway/test/router.test.mjs:66` 的动态 import 对拍（保留 `:70-73` 的固定向量）。验收：`node --test test/router.test.mjs` 的 `skipped` 从 1 → 0；`check-release-face.sh --tests` 里 wechat 的 skip 上限从 +2 收紧到 +1（余下那条是 live 联调）。
4. **[并] 4 处纯副本收回 kit**：`pi-session-integrity/src/proc.mjs:12,36`、`pi-agent-handoff/extensions/pi-subagents-support.ts:63`、`pi-file-write-guard/src/config.ts:143`、`pi-wechat-gateway/src/state-file.ts:29`（顺带解决 0644 权限）。验收：`grep -rn "function pidAlive\|function procStartTime\|function agentDirFromEnv\|function resolveAgentDir\|function writeStateJson" --include=*.ts --include=*.mjs pi-*/ web-search/ | grep -v node_modules | grep -v test` 只剩 mailbox 的合法例外 + kit 本身。
5. **[门] 把三条「边界不变量」做成机检**，接进 `tools/verify.sh`：
   - G1 工具名唯一：全仓 `registerTool` 的 `name:` 无重复（现在唯一重复是 web-search 双面，删 MCP 后应绿）；
   - G2 状态根唯一：`state/auto`、`state/agent-handoff`、`state/reload-queue` 各只有一个包的写路径（本轮矩阵即判据）；
   - G3 skip 不许长期存在：`check-release-face --tests` 的 skip 上限改成与实际值相等（现在 wechat 声明 +2 实际 1 ⇒ 放宽了一倍）。
   验收：注入一条重复工具名/多写状态根/超上限 skip，门必红（阴性控制）。
6. **[文] 仓根加一节 OWNERSHIP**（或 `docs/ownership.md`）：事件 → owner、状态目录 → 唯一写者、工具名 → 包，三个表照 lane B 的矩阵落盘；`pi-plugins doctor` 顺带打印冲突项。验收：新增一个事件 handler 时能在表里查到 owner。

## 风险与验收

| 建议 | 风险 | 回滚 |
|---|---|---|
| 删 web-search MCP 条目 | 有人在子代理里靠 MCP 的 `websearch` CLI？不会——CLI 是 `bin/websearch.mjs`，独立于 MCP | 恢复 mcp.json 那 8 行 |
| pi-hub-status 退役 | 以后想 `/hub` 要 `pi -e` 或 `pi install` | registry 改回 group=自研插件 |
| slug 对拍删除 | 失去唯一的跨包一致性检查——但该检查现在是空转（skip），保留反而给人「有门」的错觉 | git 回滚 |
| 4 处副本收回 kit | 行为差异（trim 语义、procStart 参数）可能引入回归；handoff 0.10.2 刚因此修过 bug | 单包 revert + 各自的 `npm test` |
| 新门 G1–G3 | 假红（合法重复）需要白名单；白名单必须写理由 | 门脚本加 `--baseline` 棘轮 |

**不建议做**：把 pi-reload-queue / pi-undo / context-meter 合并进 pi-auto。三者都小（<320 行）、单一职责、边界干净；合并只会把「settle 顺序」与「原生 /reload 抢不到」这些既有复杂度塞进已 4.5k 行的 auto，属于把耦合当精简。
