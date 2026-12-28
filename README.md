# pi-plugins

自研 [pi](https://pi.dev) 插件 / 扩展的源码（monorepo，每个子目录一个独立 npm 包）。

## 生态全貌：先装 `pi-plugins-ecosystem`

以 [catalog.json](pi-plugins-ecosystem/catalog.json) 查看分层和依赖，以 [registry.tsv](registry.tsv) 查看本机路径与生命周期。数量不手抄，目录检查会核对 workspace、清单和退役状态。

```bash
# 在本仓根目录（已装 workspace 依赖）直接跑，无需全局安装
node pi-plugins-ecosystem/bin/pi-ecosystem.mjs list       # 分层、是否声明；版本看 pi list
node pi-plugins-ecosystem/bin/pi-ecosystem.mjs doctor     # 检查包与依赖清单
node pi-plugins-ecosystem/bin/pi-ecosystem.mjs add --all # 只预览缺少的插件，不执行
python3 bin/pi-plugins doctor --offline                  # 本机接线，不调用模型
node scripts/check-catalog.mjs --check                   # 核对仓内目录
```

其他机器可用 `pi install npm:pi-plugins-ecosystem`，随后用 `/ecosystem` 看声明状态。`core` 是基础插件，`optional` 按场景启用，`lib` 随依赖安装，`entry` 是目录入口，`retired` 只保留兼容记录。`add` 只有加 `--run` 才会安装。

为什么不是「一个元包装全家」：pi 会安装包的 `dependencies`，但**不会加载**依赖包自己的 extensions/skills；要加载只能把 `node_modules/<包>/...` 逐条手写进 `pi` manifest，且与单独安装同一个包并存时会双载。所以入口做成「目录 + 安装器」，每个包保持独立发版。

## 全部包

| 目录 | npm 包 | 一句话 |
|---|---|---|
| `pi-agent-handoff` | `pi-agent-handoff` | session_handoff：写自包含 brief、自动换新会话、brief 落盘、新会话首句默认是指针；pi-subagents 换会话提示交由上游 sessionSwitch（本机钉带 #3383 的 fork，上游发版后切回）… |
| [pi-astra-guard](pi-astra-guard/README.md) | `pi-astra-guard` | 已退役，仅兼容旧入口；新配置只加载 [Auto](pi-auto-unified/pi-auto/docs/model-policy.md)。 |
| `context-meter` | `pi-context-readout` | 纯测量、不催办：`context_usage` 工具 + `/context` 命令 + 底栏 40/60/80% 阈值标记（按当前读数现算，读数掉回线下即消失）。 |
| `pi-bash-guard` | `pi-bash-guard` | bash 变异面判据（检测 + 按 kind 档位）唯一库实现：detectBashMutations / detectBashMutation / bashMutationReason + evaluateBashFace / resol… |
| `pi-bash-timeout` | `pi-bash-timeout-guard` | bash 调用硬超时兜底 + 无输出静默看门狗（默认 idle 600s/warn 60s，idle=0/OFF 不覆写，bash 覆写冲突检测，codemode 嵌套覆盖，user_bash 合并 timeout+idle；阶段2）… |
| `pi-file-write-guard` | `pi-file-write-guard` | 拦住「read 截断后 write 全量覆盖」、未读就写、覆盖别人后改；含 bash 变异拦截（dd/truncate 硬拦，sed/perl/redirect/tee 首次拦、之后 warn_after_block）；图片读不按截断处理… |
| `pi-session-integrity` | `pi-session-integrity` | 会话「一个写者」守卫（不复制历史、不持锁、不拦输入）：原子 owner 指针（首写者胜出）+ claim 心跳 + /proc 写 fd 检测 + follower 只读登记 + 分歧点快照；用例 82 |
| `pi-mailbox` | `pi-mailbox` | 给正在跑的交互会话递消息（含 presence writer 入口，用户只需配置本包）：文件信箱 + 可寻址 presence 名册（pid/cwd/labels/session id）+ 过期件拦截… |
| `pi-session-jsonl` | `pi-session-jsonl` | 会话 JSONL 只读解析库（L1，零 runtime 依赖、零宿主 import）：行/文本解析、header 发现、活跃分支/尾信号/compaction、.gz 透明、UTF-8 边界截断、尾窗体检、摘要归约、目录列举/布局；不含写/修复/owner/claim/锁与汇报选择策略；供 pi-last-report / pi-session-integrity 消费… |
| `pi-session-registry` | `pi-session-registry` | 在线名册（presence）库（唯一实现，内部依赖；writer 入口由 pi-mailbox 加载… |
| `pi-presence-contract` | `pi-presence-contract` | 在线名册（presence）契约库（L1，零 runtime 依赖、零宿主 import）：根/路径、字段与版本、心跳、pid/procStart 判活、labels、GC 判据、原子写、读面；供 pi-session-registry / pi-mailbox / pi-peer-agent 与外部 wechat-gateway 共用… |
| [pi-auto](pi-auto-unified/pi-auto/README.md) | `pi-auto-unattended` | 会话内 loop、开机简报与交接；[声明式模型策略](pi-auto-unified/pi-auto/docs/model-policy.md) 默认保护 Astra / Sol；[独立启动器](pi-auto-unified/autostart/README.md) 按目录自启，不依赖 Hub。 |
| `pi-auto-unified/pi-auto-bg` | `pi-auto-bg` | 后台命令（独立 L2 插件包）：auto_bg 起与 pi 脱离的长命令，rc 落盘即带日志尾叫醒归属会话；超时保底（默认 6h，procStart 身份核对后杀进程组）；按 sessionId/origin 归属与结单留档… |
| `pi-auto-unified/pi-auto-timer` | `pi-auto-timer` | 会话内计时器（独立 L2 插件包）：auto_timer set/list/cancel + /timer；相对时长最长 7 天，按 sessionId/origin 归属，fork/交棒收养、reload/resume 继承… |
| `pi-auto-unified/pi-auto-core` | `pi-auto-core` | pi-auto 家族共享运行时与 `pi-auto-core/model-policy` 纯判据（L1 库，非扩展）：autoRoot/statePath/audit、AutoState/readState/writeState/pruneDeadSessionStates… |
| `pi-auto-unified/pi-auto-lease` | `pi-auto-lease` | hub 代管会话等待件心跳实现库（内部依赖；入口由 pi-auto-unattended 的 lease 薄入口加载… |
| `pi-auto-unified/pi-auto-boot` | `pi-auto-boot` | 开机简报实现库（内部依赖；入口由 pi-auto-unattended 的 boot 薄入口加载，不在 pi list 单列）：PI_BOOT=1 + startup 认领 INBOX（rename CAS）+ 指针首轮简报；/boot-inbox TUI 命令（status/set/clear/pointers）… |
| `pi-undo` | `pi-undo-stack` | `/tree` 的快捷入口（同一套原生 navigateTree 导航）：`/undo`（alt+u）栈式撤回当前分支最后一条 user 消息并回填编辑器，可连按逐级回退（含首条消息：回根由宿主 resetLeaf + 刷新内存视图）… |
| `web-search` | `pi-web-search-local` | pi 薄适配包（通用核心拆到独立仓 web-search-core）：多后端联网搜索/抓取（扩展与 MCP 共用核心实现：Firecrawl/Brave/Exa/Tavily/Brig… |
| `pi-reload-queue` | `pi-reload-queue` | 已退役（DEPRECATED：不再改活跃工具面，已从 settings.json 移除，不再加载）；原职责把「忙时想 /reload」的意图排队（/reload-later、/rl、ctrl+shift+r、reload_runtime… |
| `pi-plugin-kit` | `pi-plugin-kit` | 零宿主依赖、零模块级状态的叶子工具包（L0）：agentDir / expandHome / canonPath / readJson / fileMtimeMs / fileFingerprint / createFingerprintC… |
| `pi-peer-agent` | `pi-peer-agent` | 拉起一个完全对等的平级 pi 会话（不是 subagent/子会话）：进程内 provider（pi.session.spawn.provider）+ JSON CLI + spawn_peer_session 工具 + /spawn + … |
| `pi-plugins-ecosystem` | `pi-plugins-ecosystem` | 生态入口（不是功能插件）：catalog.json 随包发布全部包的 npm 名/种类/tier/依赖（不记版本）（与清单、registry 退役状态对拍）… |
| `pi-taskboard` | `pi-taskboard` | 机械任务领取栏（项目内事务驱动）：SQLite 单一真源 + 原子领取租约（attempt/last_token fencing）+ deps 门 + 命名资源互斥锁 + 派发前资源约束预检（内置 cpu/mem/device/lockfi… |
| `pi-session-inject` | `pi-session-inject` | 消息注入（G5 message-inject）唯一库实现：normalizeInjectOptions / injectUserMessage / tryInjectUserMessage / injectCommand / isStale… |
| `pi-source-gate` | `pi-source-gate` | takeover/allow.json 来源闸（G5 source-gate）唯一库实现：parseAllowDocument（失败带 problem 码）/ allowWorkspace / resolveAllowFile / sour… |
| `pi-notify-core` | `pi-notify-core` | 统一通知核心（L1 库）：normalizeNotificationEvent（事件契约/互斥校验）/ planNotification（deliver/queue/spawn/wake/reject/drop 纯决策… |
| `pi-sudo-gate` | `pi-sudo-gate` | 插件侧 sudo 审批门（替代 hub 侧 Unix socket sudo bridge）：两步 ctx.ui.confirm 准入 + ctx.ui.input 取密码（additive masked/sensitive 待 hub ui_request），不建 socket；拒绝/取消/超时/非 TLS 非本机 403 一律 fail-closed… |
| `pi-project-rules` | `pi-project-rules` | 项目自注册规则（.pi/rules/registry.json + 准则文档）：确定性校验/漂移门禁 + tool_call 阅读引导/单次人工确认/规则面写保护；不抗同 uid 蓄意绕过；用例 25 |
| `pi-pool-signal` | `pi-pool-signal` | 只读模型池网关信号（quota_cooldown/rpm_throttled/upstream_blocked/flaky/healthy/unknown）：deferred 工具 pool_signal… |
| `pi-last-report` | `pi-last-report` | 只读插件（deferred 工具 last_report，无 CLI/库出口）：从别的 pi 会话 JSONL 取活跃分支最后一条正式汇报正文（stopReason=stop 且非空 text 块… |

装一个活跃插件：`pi install npm:<包名>`（本地检出则让 `<agent dir>/settings.json` 的 `packages` 指向该目录）。

## 包的可移植性契约（别人机器上应该怎么表现）

- **自包含**：tarball 里带全部运行代码；运行时依赖只有 `dependencies` 里声明过的 npm 包。宿主提供包（`@earendil-works/*`、`typebox`）只写 `peerDependencies`，绝不带副本（带副本会造出第二份类/注册表）。
- **宿主 peer 默认 optional**：被 hub/库消费的插件包（pi-mailbox / pi-session-integrity / pi-auto 家族）给 `@earendil-works/pi-coding-agent` 标 `peerDependenciesMeta.*.optional = true`，让纯 Node 依赖方安装时不被 npm 自动拉入整套 pi-coding-agent / LLM SDK；真实 pi 宿主仍通过 peer 匹配加载扩展。契约子路径（`pi-mailbox/contract`、`pi-session-integrity/core`）必须保持纯 Node、无宿主 import。
- **环境无关**：不硬编码作者路径；配置只从 `PI_CODING_AGENT_DIR`/`HOME`/项目 `.pi/` 与各包自己的环境变量读，缺省就走默认值。
- **零配置**：装完即用，不需要写额外配置。需要外部服务的包（`pi-peer-agent` 要 pi-hub）在各自 README 顶部写明前置，缺前置时只给一条可执行提示、不崩。
- **幂等发布**：同一份源码 `npm pack` 两次逐字节相同（tarball sha256 一致），拿到包的人行为一致。
- **平台差异（如实写）**：Linux 专有读取只有两处 —— `/proc/<pid>/stat` 用于排除 pid 复用、`/proc/<pid>/fd` 用于找「以写方式打开着会话文件的进程」。非 Linux 上它们**降级**：pid 判活退回 `kill(pid, 0)`（证明不了 starttime，宁可不接管活进程），写 fd 检测返回空（不假装检测过）。

安装面与 API 见各子目录的 `README.md`；许可证见各包的 `LICENSE`。
