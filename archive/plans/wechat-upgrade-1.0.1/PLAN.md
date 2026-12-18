# 微信插件升级 0.6.3(+本机补丁) → 上游 1.0.1 — PLAN

## 背景
- 现役：`~/pi-plugins/pi-wechat-assistant-src`（master，基线 npm 0.6.3 + 9 项本机补丁），pi 以本地路径安装，源码即生效。
- 上游：`shenjiecode/pi-wechat-assistant`，已 `git remote add upstream`；目标 tag `v1.0.1`（2026-12-01）。
- 升级动机：0.6.4–1.0.1 修了图片规范化(#37)、-2 拒收补发(#53)、`/new`(#49)、锁 PID 复用(#61)，并把扩展编排收敛进 `BridgeRuntime`。本机补丁里「参数补全」已被上游 #34 覆盖。
- 工作区：`~/pi-wechat-upgrade`（`git worktree add -b upgrade/v1.0.1 v1.0.1`），**现役目录不动**，验证通过后再切。

## 门禁
- G0 基线（已在 v1.0.1 上跑过）：`npm ci` + `npm test` **473 passed / 2 skipped**、`npm run typecheck` 0、`check:architecture` 0。
- 每个补丁 commit 后：`npm run typecheck && npx vitest run <相关测试>`；收尾整跑 `npm test` + `check:architecture` + `check:package`。
- 切换后（现役目录）：`tsc -p tsconfig.json`、`test/completions.test.ts`（若保留）、`pi-wechat-assistant-patches/smoke/*.mjs` 4 个全绿。

## 补丁映射（本机 0.6.3 补丁 → 1.0.1 落点）

| # | 本机补丁 | 1.0.1 现状 | 落点 / 结论 |
|---|---|---|---|
| 8 | `/wechat` 参数补全 | 已有（#34, v0.6.5） | **丢弃**，用上游实现；`src/extension/completions.ts` 不进新树 |
| — | `send-policy` ApiError 结构兜底 | 无 send-policy | 随 P1 新建，保留兜底（jiti 双实例） |
| 1 | 发送节流 + 重试 | 无（只有 -2 去 token 重试一次） | `src/wechat/client.ts` 加 `sendPolicy`/`serializeSend`/`sendTextWithRetry`；`runtime` 注入 |
| 2 | 分片 4000 + 可配 | 仍 800 | `message.ts` 默认取 `DEFAULT_TEXT_CHUNK_LIMIT`；调用点传 `resolveTextChunkLimit` |
| 3 | 长轮询看门狗 85s | 无 | `runtime.runPoll` 包 `withStallTimeout` |
| 4 | -14 自愈（30/60/120s） | 直接停桥 | `runtime.runPoll` 的 `SessionExpiredError` 分支 |
| 5 | 上线提示 | 无 | `runtime.runPoll` 起始处 + 配置键 `startup-hint` |
| 6 | 远程中文别名 + /help 单一命令表 | 有 /help 文案、无别名/未知命令提示 | `remote-commands.ts` 加 `COMMAND_HELP`/`ALIASES`/`resolveRemoteAlias`；`runtime` 入站处做别名映射 |
| 7 | `/wechat status` 连接健康 | 无 | `status.ts` 加 `BridgeHealth` + 展示；health 由 runtime 维护 |

配置面（1、2、5 共用，一次做完）：`BridgeConfig` 加 `textChunkLimit/sendIntervalMs/sendMaxRetries/startupHint`，`config-values.ts` 加 resolver + `parseSendSetting`，`config-commands.ts` 加 4 个键，`command-completion.ts` 的 `CONFIG_KEYS` 同步。

## commit 顺序（worktree `upgrade/v1.0.1`）
1. `feat(config): 发送策略/分片/上线提示配置项`（config 层，无行为变化）
2. `feat(send): 串行发送 + 片间隔 + 重试（含 ApiError 兜底）`
3. `feat(chunk): 分片默认 4000 且可配`
4. `feat(poll): 长轮询看门狗 + -14 自愈 + 连接健康`
5. `feat(startup): 上线提示推送到微信`
6. `feat(remote): 中文别名 + 单一命令表 /help + 未知命令提示`
7. `test+docs+ledger`：补测试、同步 `pi-wechat-assistant-patches`、`registry.tsv`

## 切换与回滚
- 切换：现役目录 `git checkout upgrade/v1.0.1`（worktree 分支已含补丁；或把 worktree 的提交 fetch 回来）。
- 回滚：`git checkout master`（现役 0.6.3+补丁随时可回）。
- 切换后：`/reload` 或重启 pi；观察 `/wechat status`、发一条微信验证、`/wechat config` 键位。

## 已知风险
- 1.0.1 破坏性变更：最低 Pi 宿主 >=1.2.0（本机 1.7.0 ✓），导入名 `@earendil-works/pi-coding-agent`。
- 状态目录改为按 `HOME` 动态解析：与旧路径一致（`~/.pi/...`），但 `config.json` 里本机的 `sendIntervalMs` 等键上游不认识 ⇒ 重加字段后才生效。
- 上游 outbox（-2 补发）与本地「重试」叠加：重试只针对限流/5xx，outbox 负责拒收后补发，语义互补，需在测试里确认不重复发送。
- 无真机：微信收发验证需用户扫码/发消息，自动化只到 HTTP 级（上游 tests/e2e 用零 mock 本地服务）。


## 结果（2026-12-03 完成）

- 现役目录 `~/pi-plugins/pi-wechat-assistant-src` 已 checkout `upgrade/v1.0.1`（= 上游 v1.0.1 + 7 个回移 commit，tip `44c6ccf`）；`master` 保留 0.6.3+补丁作回滚点。
- 门禁全绿：`npm test` **488 passed / 2 skipped**（宿主 devDep 1.7.0）、`typecheck`、`check:architecture`、`check:docs`、`check:package`。
- smoke：wx-smoke 20 项、wx-smoke2 3 项、wx-register 4 项、wx-completions 10 项，全绿。
- 语义修正两处（与 0.6.3 时期不同）：`ret=-2` 不在客户端重试（交 outbox），网络超时不重试（可能已送达）；发送节流按「发起时刻」而非串行等待（否则与 outbox 在途发送互锁）。
- 上游已有、不再重复：参数补全(#34)、outbox 补发(#53)、`/new`(#49)、图片规范化(#37)、锁 PID(#61)。
- 待人工：`/reload` 后扫码/发消息做一次真机确认（无自动化覆盖微信侧真实收发）。
