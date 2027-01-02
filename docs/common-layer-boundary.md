# 公共层边界与 hub 解绑裁定

> 记录日期：2026-12-27。
> 本裁定适用于 `pi-plugins/self`（自研 pi 插件 monorepo）与 `npm-packages` 下的相关独立服务。

## 一、方向

1. **hub 继续特化适配 pi**，不需要“脱离 pi 生态”。
2. hub **不再在服务器侧定义插件能力、权限和形状**，也不再为每个插件的 GUI 交互写专门逻辑；hub 只做 **TUI 等价命令的展示与调用**（以及事件流展示）。
3. hub 与自研插件信息**解绑**：插件能力、参数形状、权限模型、失败语义由插件自己拥有。
4. 部分底层希望**不依赖 pi，也不依赖插件**（已经有非 pi 消费方，例如 `wechat-gateway` 读取 presence 名册）。

## 二、可抽为公共业务层的清单

| 优先级 | 抽什么 | 目标形态 / 消费方 | 边界 |
|---|---|---|---|
| 1 | **在线名册（presence）契约库** | 零 pi / 零插件依赖的纯库；`pi-mailbox`、`pi-peer-agent` 与 `wechat-gateway` 共用，消除双实现 | 只含 `<root>/presence/<pid>.json` 契约、心跳、pid/procStart 判活、labels、GC 判据、原子写；不含 mailbox / pi 会话 / 插件逻辑 |
| 2 | **会话 JSONL 只读解析层** | 零 pi runtime 依赖的纯解析库；`pi-last-report`、`pi-session-integrity`（只读部分）、`pi-workspace-sync`、`pi-session-rehome` 可共享 | 活跃分支解析、尾部截断/提示、compaction、`.gz`、UTF-8 边界；不含写操作、owner、单写者防护、salvage 安全逻辑 |
| 3 | **hub ↔ TUI/插件的通用命令桥薄协议** | 只定义通用命令发现/调用/结果/事件流；hub 只展示和调用 TUI 等价命令 | 不定义插件能力 schema、权限模型、per-plugin GUI 逻辑；插件动作、参数形状、失败语义留在插件；不把 handoff/lease/spawn 等业务 API 固化进 hub |
| 4 | **hub HTTP 传输面复用** | `pi-hub-client` 继续作为传输层唯一实现；`pi-auto-lease` 等直接 `fetch` 收敛到它（`pi-taskboard` 已删除 `pi-hub-client` 依赖并[退役独立 Webhook](../pi-taskboard/README.md#从-015x-升级到-0160)） | 只收口端点解析、鉴权头、JSON 传输、错误信封；失败词表、超时、重试、`pi-auto-lease` 的严格安全门槛留在原包；hub 保持 pi 特化，不要求客户端脱离 pi |
| 5 | **统一通知出口到 `pi-notify-core`** | 新/改通知路径统一走 `pi-notify-core` | 不再新建第二套通知逻辑；未来出现非 pi 消费方时再拆纯策略与 pi/mailbox 适配 |

暂不抽：

- `pi-plugin-kit` 不强制拆成“通用 kit / pi kit”；只要求新的**非 pi 消费方库**尽量不依赖带 pi 语义的部分，或做成零依赖。
- 凭据 / keyring 库：`web-search-core` 已退役，待出现至少两个活跃消费者再考虑。
- 插件能力 / 权限目录：不放 hub，也不放公共库。

## 三、保持分离的清单

| 类别 | 包 | 原因 |
|---|---|---|
| hub 本体与客户端 | `pi-hub-server`、`pi-hub-client`（`pi-hub-live-relay` 已按 D24 并入 `pi-hub-server` 0.86.0） | hub 继续特化 pi；做 TUI 等价展示/调用与实时流；逐插件 GUI、权限、能力定义归插件 |
| 安全/权限边界 | `pi-file-write-guard`、`pi-bash-timeout-guard`、`pi-project-rules`、`pi-session-integrity`、[Peer 来源闸](../pi-peer-agent/src/spawn/allow.mjs) | 权限与 fail-closed 语义归各自插件，不由 hub 或公共控制层持有；只共享叶子判据（如 `pi-bash-guard`） |
| pi TUI/工具薄插件 | `context-meter`、`pi-last-report`、`pi-pool-signal`、`pi-undo-stack` | 各自绑定不同 tool/command/UI 事件；只把纯解析逻辑外置为独立库 |
| 独立状态机 | `pi-taskboard`、`pi-auto-timer`、`pi-auto-bg`、`pi-auto-boot`、`pi-auto-lease` | 数据模型与生命周期不同；共享运行时继续在 `pi-auto-core`，不做成 hub 能力 |
| 协议失败语义不同 | `pi-agent-handoff`、`pi-peer-agent` | 只复用通用传输，不合并失败语义与回退策略 |
| 独立服务/外部仓 | `wechat-gateway-cli`、`pool-gate`、`pi-workspace-sync`、`pi-session-rehome`、`pi-wechat-gateway` | 独立部署、无 pi 宿主依赖；只通过纯契约库共享，不反向依赖插件或 hub 私有协议 |
| 生态元数据 | `pi-plugins-ecosystem` | 仅服务本机插件目录与安装指引，不作为 hub 的插件能力注册表 |

## 四、替代顺序

- **通用能力先迁出。** [目录](../pi-plugins-ecosystem/README.md#tiers)只读，安装交给宿主；[公开检索](../web-search/README.md#usage)直连上游，不补同名包装。专用浏览器与公开检索分开选用。
- **可选插件先验证不装的路径。** [撤回](../pi-undo/README.md)优先 `/tree`，[读数](../context-meter/README.md)优先底栏，[池状态](../pi-pool-signal/README.md)以网关 CLI 为准。仅保留原生缺少的操作守卫、可机读调用和降级语义。不把目录里的选装项当作默认装机清单。
- **涉及执行权先做等价试验。** [单写者](../pi-session-integrity/README.md)与[租约换手](../pi-taskboard/README.md)不能凭相似命令替换；至少验证失联、旧写者拒绝、进度与外部副作用。迁移前核对使用方、版本、回退和重复加载，未通过不切换。

### 公共层既有实施顺序

1. 先抽 **presence 契约库**（消除 `wechat-gateway` 与 `pi-session-registry` 双实现）。
2. 抽 **会话 JSONL 只读解析库**（只读，不碰写路径/安全逻辑）。
3. 定 **hub 通用 TUI 等价命令桥协议**；hub 侧移除 per-plugin GUI、能力形状、权限定义；之后再决定 `lease` / `taskboard` 走哪条通用通道。
4. **纯传输收敛到 `pi-hub-client`**（当前仅 `pi-auto-lease`），不扩成插件能力定义面。
5. **统一通知出口**；凭据库等第二个消费方出现后再抽。

## 五、进展

- 2027-01-01：微信 CLI 0.15.0 在同一安装范围选装官方 MCP SDK v2。[C18](../tests/contracts/contract-c18.mjs)验证实际安装包与 Pi 客户端互通，不再比对自研错误码表。`mcp-stdio-server` 仅供历史版本安装，不再是开发依赖。

- 2027-01-01：[搜索迁移](../web-search/README.md)：通用 Pi 工具和独立 MCP 直接使用 `pi-web-access`，不在本仓包装。`pi-web-search-local` 1.x 是独立可选的专用 Firefox 工具，不注册同名搜索，不读凭据，不自动回退到有身份的浏览器。

- 2026-12-31：[名册写入](../pi-mailbox/extensions/presence-writer.ts)归 Mailbox；[平级筛选与复用](../pi-peer-agent/src/peer-selection.mjs)和来源闸归 Peer。两者独立消费 `pi-presence-contract`，不反向依赖。`pi-session-registry` 和 `pi-source-gate` 仅为历史版本保留 npm 兼容，`pi-reload-queue` 和 `pi-sudo-gate` 仅保留退役记录。Hub 的通用敏感输入能力不依赖 sudo 插件。`pi-session-inject` 与 `pi-bash-guard` 继续独立。

- 2026-12-27：第 1 项已落地——新增零依赖 L1 包 `pi-presence-contract`（0.1.0），`pi-session-registry` / `pi-mailbox` / `pi-peer-agent` 已迁移；`wechat-gateway` 侧迁移要点已记录（需发版后在其独立仓接入）。受影响包测试 + `contract-check` 37 项全 PASS。
- 2026-12-27：`pi-auto-lease` 的 hub HTTP 传输已收敛到 `pi-hub-client`（严格安全门槛保留在包内）；`pi-taskboard` 的 webhook 因签名原始字节/自定义鉴权语义不同保留原实现。
- 2026-12-28 校正：`pi-taskboard` 已删除 `pi-hub-client` 依赖（跨项目调度/开机拉起随版本移除），当前 hub HTTP 传输收敛方仅 `pi-auto-lease`。
- 2026-12-27：第 2 项已落地——新增零依赖 L1 包 `pi-session-jsonl`（0.1.0），`pi-last-report` / `pi-session-integrity`（只读路径）已迁移；`pi-workspace-sync` / `pi-session-rehome` 侧后续迁移要点已记录（需发版后在其独立仓接入）。受影响包测试 + `contract-check` 全 PASS。
- 2026-12-27：已 mailbox 通知 hub 侧活跃 agent（session 3358db51-c1e1-49b8-bd93-f57936e7c49d）自行派子代理处理 hub 去插件化与通用 TUI 命令桥。
- 2026-12-27：hub 0.87.0 去插件化批次检查——服务端/网页 per-plugin GUI 退场并保留通用命令面，`gate --fast` PASS；发现窄令牌白名单仍指已删除的 `/v1/handoff` 导致 hub 代管会话内 handoff/peer spawn 断点，已排队 mailbox 通知 hub 侧确认修复。
- 2026-12-27：明确通知豁免：`pi-auto` boot-done 的 `wechat-gateway send` 与 `pi-taskboard` 的 webhook 回调不并入 `pi-notify-core`（前者是微信网关 outbox，带 slug/priority/detached 语义；后者是 HMAC 签名的通用 webhook，不是 mailbox 通知面）；其余 mailbox 通知出口均经 `pi-notify-core`，C39 保持通过。
- 2026-12-27：插件侧后续两件修正已落地：① hub 0.87.0 窄令牌通用会话面兼容——`pi-agent-handoff` / `pi-peer-agent` 主路径确认窄令牌走 `GET/POST /v1/sessions` + prompt/abort（不依赖已删除 `/v1/handoff`），仅旧 hub（404/405 或旧版窄令牌 403）保留 legacy 回退并改主端点错误归因，注释/README/SKILL/CLI/工具文案同步；② `pi-peer-agent` 复用投递 `deliverViaMailboxSend` 移除直接 `execFileSync("mailbox-send")`，改消费 `pi-notify-core` 新增的 `buildReuseDeliveryEvent` / `planReuseDelivery` / `buildReuseDeliveryArgs` + `dispatchMailboxNotification`，C39 复用投递豁免已移除；受影响包测试 + contract-check 全 PASS。
- 2026-12-28：hub 专用 boot GUI 退场落地：`pi-auto-boot` 0.3.0 删除 `boot-list.txt` / `boot-aliases.tsv` 及 `readBootList` / `saveBootList` / `validateBootList` 等导出（唯一消费者已随 hub 去插件化消失）；保留 `pi-auto-boot/contract` 的 INBOX/pointers 路径闸与读写；新增 `/boot-inbox` TUI 命令（status/set/clear/pointers，确认闸 + 路径闸 + 原子写/备份），`pi-auto-boot` 用例 35 通过。
- 2026-12-28：orphan `pi-auto-unattended/contract` 清理落地：`pi-auto-unattended` 8.0.0 移除 `./contract` 导出并删除 `src/contract.mjs` / `src/contract.d.mts`；保留 `src/contract.ts` 为内部测试门面；判活契约唯一发布出口为 `pi-auto-core/contract`（AUTO_API_VERSION=4）；C38、文档与 registry 同步，`contract-check` 检查表 36 条（C1–C29 + C32–C35 + C38–C40；本机 pass=37 skip=1，C34 因邻仓 `pi-hub-client` 候选缺失诚实 SKIP），`pi-auto-unattended` 153 用例通过。
- 2026-12-28：清理进展——hub 侧窄令牌白名单已修复（`/v1/handoff` 退场后通用会话面 `GET/POST /v1/sessions` + prompt/abort/lease 正常放行，hub 代管会话内 handoff/peer spawn 不再断点）；分层边界文档数字对齐（`contract-check` 36 条检查、C34 邻仓缺失 SKIP、`pi-auto-unattended` 153 用例实测）。

- 2026-12-30：mailbox 会话认领任务读面与 `--avoid-claimed` 路由落地：新增纯 Node 只读契约 `pi-taskboard/contract`（doing/reserved 租约与成员槽）与 `pi-agent-handoff/contract`（交接审计 brief/goal），[`pi-mailbox/tasks` v2](contract-mailbox.md#83-认领任务可见与---avoid-claimed-路由2026-12-30兼容变更) 分别派生 `claimedTask`（任务板当前有效认领）和 `handoffContext`（交接历史，仅展示），缺来源/读失败各自返回 null；`mailbox-send --avoid-claimed`（opt-in，只配 `-C`）只排除有当前有效认领的会话，剩 0 且配 `--spawn-if-missing` 走既有 `pi-peer-agent --source mailbox` 新会话路径；`contract-check` 新增 C41（检查表 37 条，本机 pass=39 skip=0；C34 依赖邻仓 `pi-hub-client` 候选，缺失时诚实 SKIP）。
