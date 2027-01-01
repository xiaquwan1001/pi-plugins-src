# pi-plugins

自研 [pi](https://pi.dev) 插件 / 扩展的源码（monorepo，每个子目录一个独立 npm 包）。

## 生态全貌：先装 `pi-plugins-ecosystem`

以 [catalog.json](pi-plugins-ecosystem/catalog.json) 查看分层和依赖，以 [registry.tsv](registry.tsv) 查看本机路径与生命周期。数量不手抄，目录检查会核对 workspace、清单和退役状态。

```bash
# 在本仓根目录（已装 workspace 依赖）直接跑，无需全局安装
node pi-plugins-ecosystem/bin/pi-ecosystem.mjs list       # 分层、是否声明；版本看 pi list
node pi-plugins-ecosystem/bin/pi-ecosystem.mjs doctor     # 检查包与依赖清单
node pi-plugins-ecosystem/bin/pi-ecosystem.mjs add        # 只预览缺少的核心插件
python3 bin/pi-plugins doctor --offline                  # 本机接线，不调用模型
node scripts/check-catalog.mjs --check                   # 核对仓内目录
```

其他机器可用 `pi install npm:pi-plugins-ecosystem`，随后用 `/ecosystem` 看声明状态。以下安装行为以本仓源码（目录包 0.5 起）为准，0.4.x 不要直接执行 `add --run`。`core` 是基础插件，`optional` 按场景启用，`lib` 随依赖安装，`entry` 是目录入口，`retired` 只保留兼容记录。`add` 默认只补个人和项目均未声明的核心插件。需要其他插件时用 `add <包名>`，批量选装见[安装说明](pi-plugins-ecosystem/README.md#tiers)。只有加 `--run` 才会安装。

为什么不是「一个元包装全家」：pi 会安装包的 `dependencies`，但**不会加载**依赖包自己的 extensions/skills；要加载只能把 `node_modules/<包>/...` 逐条手写进 `pi` manifest，且与单独安装同一个包并存时会双载。所以入口做成「目录 + 安装器」，每个包保持独立发版。

## 2027-01-06 常规窗口提案

在有[已核实基线和开发快照](docs/development-release-decoupling.md#45-本地命令)的检出运行：

```bash
python3 bin/pi-plugins release plan --ref HEAD --intents docs/release-2027-01-06.json
```

[本次选包](docs/release-2027-01-06.json)只用于评审，不是发布许可。工具按 npm 依赖排序；以下各批须分别选包、[验收最终产物](scripts/README.md#最终产物验收)和确认。不要用整份提案上传。基线或改动有变化时重新核对，窗口结束移除此提案。

1. **Auto** 可单独出补丁。核对[提醒边界](pi-auto-unified/pi-auto/docs/model-policy.md#结算与预算)和未安装上下文读数时的提示。
2. **搜索 → 目录**。先按[搜索迁移](web-search/README.md)验证独立公开工具与专用浏览器、旧客户端回退。确认 1.x 的 npm 标签与摘要后再发目录，避免 `add --all` 拉到仍提供同名公开工具的 0.x。目录升级不自动移除已有声明。
3. **Taskboard** 独立排期。验旧 Mailbox 读端、单人任务和分轮接力；发布后按[迁移说明](pi-taskboard/README.md#从-015x-升级到-0160)排空旧槽和投递，另约[统一切换与回退](tools/taskboard-cutover/SKILL.md)。不混用新旧写端。

## 全部包

| 目录 | npm 包 | 一句话 |
|---|---|---|
| `pi-agent-handoff` | `pi-agent-handoff` | `session_handoff`：用落盘的 brief 启动新会话；如有在途子任务，另查[可选的 pi-subagents 交接规则](pi-agent-handoff/README.md#the-pi-subagents-bridge)。 |
| [context-meter](context-meter/README.md) | `pi-context-readout` | `context_usage` 和 `/context` 按需统计轮次与工具调用。底栏只显示上下文阈值，交接提醒由 Auto 负责。 |
| `pi-bash-guard` | `pi-bash-guard` | bash 变异面判据（检测 + 按 kind 档位）唯一库实现：detectBashMutations / detectBashMutation / bashMutationReason + evaluateBashFace / resol… |
| [pi-bash-timeout](pi-bash-timeout/README.md) | `pi-bash-timeout-guard` | bash 硬超时兜底。默认档连续 600s 无输出时终止；显式 timeout 和 long 档只计总时长。 |
| `pi-file-write-guard` | `pi-file-write-guard` | 拦住「read 截断后 write 全量覆盖」、未读就写、覆盖别人后改；含 bash 变异拦截（dd/truncate 硬拦，sed/perl/redirect/tee 首次拦、之后 warn_after_block）；图片读不按截断处理… |
| `pi-session-integrity` | `pi-session-integrity` | 会话「一个写者」守卫（不复制历史、不持锁、不拦输入）：原子 owner 指针（首写者胜出）+ claim 心跳 + /proc 写 fd 检测 + follower 只读登记 + 分歧点快照；用例 82 |
| `pi-mailbox` | `pi-mailbox` | 给正在跑的交互会话递消息（含 presence writer 入口，用户只需配置本包）：文件信箱 + 可寻址 presence 名册（pid/cwd/labels/session id）+ 过期件拦截… |
| `pi-session-jsonl` | `pi-session-jsonl` | 会话 JSONL 只读解析库（L1，零 runtime 依赖、零宿主 import）：行/文本解析、header 发现、活跃分支/尾信号/compaction、.gz 透明、UTF-8 边界截断、尾窗体检、摘要归约、目录列举/布局；不含写/修复/owner/claim/锁与汇报选择策略；供 pi-last-report / pi-session-integrity 消费… |
| `pi-presence-contract` | `pi-presence-contract` | 在线名册（presence）契约库（L1，零 runtime 依赖、零宿主 import）：根/路径、字段与版本、心跳、pid/procStart 判活、labels、GC 判据、原子写、读面；供 pi-mailbox / pi-peer-agent 与外部 wechat-gateway 共用… |
| [pi-auto](pi-auto-unified/pi-auto/README.md) | `pi-auto-unattended` | 会话内 loop、交接提醒、计时器、后台命令、开机简报与宿主保活共用一个入口；[模型策略](pi-auto-unified/pi-auto/docs/model-policy.md)默认对 Astra / Sol 计数和提醒。[独立启动器](pi-auto-unified/autostart/README.md)按目录自启，不依赖 Hub。 |
| [pi-auto-core](pi-auto-unified/pi-auto-core/README.md) | `pi-auto-core` | 纯 Node 库：会话状态、策略、调度、只读判活契约 v5 和独立的等待箱写入口。 |
| `pi-undo` | `pi-undo-stack` | `/tree` 的快捷入口（同一套原生 navigateTree 导航）：`/undo`（alt+u）栈式撤回当前分支最后一条 user 消息并回填编辑器，可连按逐级回退（含首条消息：回根由宿主 resetLeaf + 刷新内存视图）… |
| [web-search](web-search/README.md) | `pi-web-search-local` | 仅提供专用有头 Firefox 的 `firefox_search`、`firefox_fetch`。公开检索和正文另装 [pi-web-access](https://github.com/nicobailon/pi-web-access)，不要与 0.x 混装。 |
| `pi-plugin-kit` | `pi-plugin-kit` | 零宿主依赖、零模块级状态的叶子工具包（L0）：agentDir / expandHome / canonPath / readJson / fileMtimeMs / fileFingerprint / createFingerprintC… |
| [pi-peer-agent](pi-peer-agent/README.md) | `pi-peer-agent` | 通过 `spawn_peer_session`、`/spawn` 或 CLI 启动平级会话。指定 `model` 时在发送任务前核对实际模型。 |
| [pi-plugins-ecosystem](pi-plugins-ecosystem/README.md) | `pi-plugins-ecosystem` | 目录、接线检查与按需安装。不会打包或重复加载其他插件。 |
| [pi-taskboard](pi-taskboard/README.md) | `pi-taskboard` | 用 SQLite 管理任务、租约和派发。首次写入会迁移到 v11；升级前请核对所有写端和同步端。 |
| `pi-session-inject` | `pi-session-inject` | 消息注入（G5 message-inject）唯一库实现：normalizeInjectOptions / injectUserMessage / tryInjectUserMessage / injectCommand / isStale… |
| `pi-notify-core` | `pi-notify-core` | 统一通知核心（L1 库）：normalizeNotificationEvent（事件契约/互斥校验）/ planNotification（deliver/queue/spawn/wake/reject/drop 纯决策… |
| `pi-project-rules` | `pi-project-rules` | 项目自注册规则：校验准则文档、引导工具调用、保护规则文件；Shell 引号与 heredoc 遮蔽复用 `pi-bash-guard`。 |
| `pi-pool-signal` | `pi-pool-signal` | 只读模型池网关信号（quota_cooldown/rpm_throttled/upstream_blocked/flaky/healthy/unknown）：deferred 工具 pool_signal… |
| [pi-last-report](pi-last-report/README.md) | `pi-last-report` | 用 `last_report` 或 `pi-last-report/service` 只读查询其他会话的正式汇报。 |

`pi-reload-queue` 和 `pi-sudo-gate` 已退役。目录只识别旧配置，请从个人或项目的 `settings.json` 移除对应声明。Hub 不依赖 `pi-sudo-gate`，无需补装替代插件。

装一个活跃插件：`pi install npm:<包名>`（本地检出则让 `<agent dir>/settings.json` 的 `packages` 指向该目录）。

## 包的可移植性契约（别人机器上应该怎么表现）

- **自包含**：tarball 里带全部运行代码；运行时依赖只有 `dependencies` 里声明过的 npm 包。宿主提供包（`@earendil-works/*`、`typebox`）只写 `peerDependencies`，绝不带副本（带副本会造出第二份类/注册表）。
- **宿主 peer 默认 optional**：被 hub/库消费的插件包（pi-mailbox / pi-session-integrity / pi-auto 家族）给 `@earendil-works/pi-coding-agent` 标 `peerDependenciesMeta.*.optional = true`，让纯 Node 依赖方安装时不被 npm 自动拉入整套 pi-coding-agent / LLM SDK；真实 pi 宿主仍通过 peer 匹配加载扩展。契约子路径（`pi-mailbox/contract`、`pi-session-integrity/core`）必须保持纯 Node、无宿主 import。
- **环境无关**：不硬编码作者路径；配置只从 `PI_CODING_AGENT_DIR`/`HOME`/项目 `.pi/` 与各包自己的环境变量读，缺省就走默认值。
- **零配置**：装完即用，不需要写额外配置。需要外部服务的包（`pi-peer-agent` 要 pi-hub）在各自 README 顶部写明前置，缺前置时只给一条可执行提示、不崩。
- **幂等发布**：同一份源码 `npm pack` 两次逐字节相同（tarball sha256 一致），拿到包的人行为一致。
- **平台差异（如实写）**：Linux 专有读取只有两处 —— `/proc/<pid>/stat` 用于排除 pid 复用、`/proc/<pid>/fd` 用于找「以写方式打开着会话文件的进程」。非 Linux 上它们**降级**：pid 判活退回 `kill(pid, 0)`（证明不了 starttime，宁可不接管活进程），写 fd 检测返回空（不假装检测过）。

安装面与 API 见各子目录的 `README.md`；许可证见各包的 `LICENSE`。
