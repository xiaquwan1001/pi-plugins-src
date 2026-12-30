# 任务分派清单：Auto 插件拆分与下沉

依据：[Auto 评审与离线复现](auto-refactor.md)。**14 单，仅供分派；未建单、未派发、未实施。** 第一批可独立交付；第二批不改变既有开关、提醒和安全策略；第三批先验证兼容性，再决定是否扩展公共接口。没有发布、生产切换或跨仓写入授权。

## 调度表

角色不是已指派的会话。预算为首次进度检查前的**分钟 / 工具调用数**，任一到点先回报。无前置表示依赖已满足，不代表工作树已可写。可点击单号跳到任务卡。

| 单号 | 优先级 | 角色与交付 | 前置 | 预算 | 初态 |
|---|---|---|---|---|---|
| [AU01](#au01) | P0 | Taskboard：修复 marker 投影，贯通交接测试 | — | 35 / 30 | 可派 |
| [AU02](#au02) | P0 | Auto：单次退出只释放一次 | — | 30 / 25 | 可派 |
| [AU03](#au03) | P1 | Core：统一 Timer/BG 装配与注销 | AU02 | 45 / 35 | 待前置 |
| [AU04](#au04) | P1 | 契约维护者：共享 marker 和检查点定义 | AU01、AU03 | 50 / 40 | 待前置 |
| [AU05](#au05) | P1 | JSONL：统一已落盘的嵌套调用计量 | — | 35 / 30 | 可派 |
| [AU06](#au06) | P1 | 独立复核：首批联验与依赖审计 | AU04、AU05 | 30 / 25 | 第一停点 |
| [AU07](#au07) | P1 | 模型策略：提取纯结算决策 | AU06 | 50 / 40 | 待前置 |
| [AU08](#au08) | P1 | 模型策略：拆分状态、请求和宿主适配 | AU07 | 60 / 45 | 待前置 |
| [AU09](#au09) | P1 | Boot：接管完成播报实现 | AU06 | 40 / 35 | 待前置 |
| [AU10](#au10) | P1 | Auto：统一工具与命令的开关执行 | AU09 | 35 / 30 | 待前置 |
| [AU11](#au11) | P2 | Core：提供 waiting 专用入口，验证旧出口 | AU08、AU10 | 45 / 35 | 待前置 |
| [AU12](#au12) | P2 | 协议维护者：pool-error 对拍与外包评估 | AU08 | 35 / 30 | 仅评估 |
| [AU13](#au13) | P2 | 兼容性维护者：旧 handoff 别名退役评估 | AU10 | 20 / 15 | 仅评估 |
| [AU14](#au14) | P1 | 独立复核：全链回归与交付判定 | AU11、AU12、AU13 | 45 / 35 | 最终停点 |

**调度建议**：优先 AU01、AU02，AU05 可独立起步。AU03 → AU04 串行保护 Core 出口；两个 P0 修复各自验收后即可保留，不必等待抽象。AU06 放行后分两路：AU07 → AU08、AU09 → AU10。AU12、AU13 允许交付“暂不外包 / 暂不退役”，不等待外部发布或观察期结束。不同任务即使路径不重叠，同一检出也只能有一个写者；无独立且获准的隔离检出就串行。

## 派发时随单附上

- **基线与边界**：给出实际绝对仓根、起始 SHA、前置交付 SHA 或补丁、当前任务卡和本节。先看 `git status --short --branch`，核对在途写者及子包 README。[评审基线](auto-refactor.md)只用于对照，不切回旧分支。禁碰他人改动、活动 worktree、Hub、共享服务和运行态凭据。发现同路径在写、依赖缺失或需越界就停并报告，不自行再派发。
- **写入范围**：只动卡片列明的文件和相应用例。拟建文件名是交付约定，不表示当前存在。需要改公共入口时保持显式导出、类型和打包文件一致。发布版本、依赖下限、锁文件由主维护者统一处理；用到新 API 必须列出消费者及最低可用版本要求，未完成配套前不得声明可独立发布。禁止为过门禁直接刷新契约快照。
- **隔离验证**：仅本地已有依赖；独立临时 HOME、agentDir、状态根及假发送端。不得操作真实会话、发微信或 mailbox、提交真实交接、联网安装、推送、打标签或发布。SDK 只用模拟响应。以下目录变量从[插件仓根](../package.json)在 Bash 设置，卡片命令均在仓根运行。

```bash
U=pi-auto-unified
A=$U/pi-auto
C=$U/pi-auto-core
T=$U/pi-auto-timer
B=$U/pi-auto-bg
O=$U/pi-auto-boot
L=$U/pi-auto-lease
```

- **首个检查点**：`单号 / 基线 / 写入路径 / 复现或缺口 / 用例计划`。修复先证明旧实现失败，重构先固定旧行为。到预算或有失败先说明已做和未做，不盲目重跑。
- **交付回报**：`单号 / SHA 或补丁 / 文件 / 正反例及命令、退出码、通过数、跳过项 / 依赖与兼容影响 / 未验项 / 回退办法`。主维护者检查差异并复验至少一个负例。`npm run contract` 返回 77 表示存在跳过，不是全通过；分列基线缺项和新增异常，受影响必验项不允许跳过。回退只撤本单改动，先撤依赖方，不覆盖他人工作。

## 第一批：先修复，再共享

### AU01

**保留下一批检查点，补真实 CLI 贯通测试。**

- **写入**：[Taskboard 的 nextMarkerFor](../pi-taskboard/src/core/state.mjs#L584)、`pi-taskboard/test/paths.test.mjs`、拟建 `tests/contracts/auto-next-brief.test.mjs`。不改 Auto、Handoff、数据库结构和外部 watcher。
- **交付**：在原五个展示字段上按白名单保留有效 `taskId/attempt/stage/checkpoints`；缺失不造值，空数组与未传区分。仅投影目标 cwd，不透传未知键、pid、procStart。工具只传其支持的字段，`attempt/stage` 用直接写口覆盖。
- **验收**：`node --test tests/contracts/auto-next-brief.test.mjs pi-taskboard/test/paths.test.mjs $A/test/next-marker.test.mjs pi-agent-handoff/test/brief-compose.test.mjs`。复用[报告探针](auto-refactor.md#2-离线复现)的真实 CLI 路径，不能只模拟返回 JSON。旧实现需在检查点证据处失败；修后断言字段值、证据可见、未验证优先、正文只出现一次。旧九键、坏 JSON、其他 cwd、无 marker 和未知字段均有负例。

### AU02

**确定唯一释放者，先做小修。**

- **写入**：[Auto 主入口](../pi-auto-unified/pi-auto/extensions/pi-auto.ts)、拟建 `$A/test/session-shutdown-owner.test.mjs`；优先复用[现有宿主夹具](../pi-auto-unified/pi-auto/test/session-start-owner.test.mjs#L76)，必要时只在 `$A/test/helpers.mjs` 增加可选加载次序。
- **交付**：由单元注册方各自释放，删除主入口的重复释放和不再使用的端口声明。主入口保留自己的 nudge、night、共享槽、状态和 marker 收尾。不要靠幂等短路、吞异常或删掉所有释放掩盖问题。
- **验收**：`node --test $A/test/session-{start,shutdown}-owner.test.mjs $A/test/session-scope.test.mjs $T/test/timer.test.mjs $B/test/bg.test.mjs`。在调用入口计数而非只查最终状态；基线 `2/2`，修后 Auto 先装、后装、无 Auto、各自单装每个已装单元均为 1。`quit` 清 timer，`reload/new/fork` 保留可恢复记录，BG 不误杀、不丢索引。把夹具清理发出的额外事件排除在单次计数之外。

### AU03

**把重复装配下沉到 Core，保留两个状态机。**

- **写入**：`$C/src/ports.mjs`、拟建 `$C/src/waiting-unit.mjs`、`$C/index.mjs` 与 `$C/index.d.mts`、`$C/test/waiting-unit.test.mjs`、[Timer](../pi-auto-unified/pi-auto-timer/extensions/pi-auto-timer.ts)和 [BG](../pi-auto-unified/pi-auto-bg/extensions/pi-auto-bg.ts) 两个入口。不要改两包 `src/store.ts` 或任务执行逻辑。
- **交付**：抽出注册、scope 兜底、共享 waker、启动让位与注销，注入发送函数和单元工厂。宿主 `pi.on` 和消息注入留在扩展，Core 不引宿主。沿用现有 `reconcileWaitingUnits({once:event})`、跨副本槽和按实例清理；Timer 传退出原因，BG 只停轮询。
- **验收**：`node --test $C/test/{waiting-unit,reconcile,session-start}.test.mjs $A/test/session-{start,shutdown}-owner.test.mjs $A/test/auto-wake.test.mjs $T/test/*.test.mjs $B/test/*.test.mjs`。同事件仅一次启动对齐、新事件可重跑；旧实例退出不清新实例，跨类合并与 off 清队列不变。重复 AU02 加载矩阵。

### AU04

**统一 marker 数据契约，不统一业务容错。**

- **写入**：`$C/package.json`、`$C/src/next-marker.mjs` 及 `.d.mts`、`$C/test/next-marker.test.mjs`、`$C/README.md`；[Auto marker](../pi-auto-unified/pi-auto/src/units/session/marker.ts)及工具 schema、[Taskboard 读写校验](../pi-taskboard/src/core/state.mjs#L172)和 AU01 测试。Handoff 如需对齐，仅改[快照类型](../pi-agent-handoff/src/brief-compose.ts#L54)与对应测试。
- **交付**：显式导出 `pi-auto-core/next-marker`，共用字段、状态词表与纯解析投影。保留 Taskboard 严格报错、Auto 忽略无效项、Handoff 兼容旧输入的区别。保留 `version:1`、九个基础键、可选增量、路径和原有写入/清除权限；不改 [C29 基础快照](../tests/contracts/contract-c29.mjs)。
- **验收**：`node --test $C/test/next-marker.test.mjs $A/test/next-marker.test.mjs tests/contracts/auto-next-brief.test.mjs pi-taskboard/test/{paths,features}.test.mjs pi-agent-handoff/test/brief-compose.test.mjs`。同一组样本覆盖非法状态、空白 id、非字符串证据、空数组和缺失数组。按包名导入新子路径，不从消费者相对穿透包源码。C29 与 AU01 均须通过。

### AU05

**统一已记录的工具调用统计。**

- **写入**：[JSONL 计数库](../pi-session-jsonl/index.mjs#L794)、`pi-session-jsonl/index.d.mts`、包 README 与 `test/turns.test.mjs`；[Context Meter 入口](../context-meter/extensions/pi-context-readout.ts#L69)、其 `src/readout.ts` 和测试；[Auto 分支投影](../pi-auto-unified/pi-auto/src/units/session/branch.ts#L98)、`$A/test/model-policy.test.mjs`。
- **交付**：新增 `countSessionActivity(entries)`，返回原统计和 `nestedToolCalls/allToolCalls`；`countSessionTurns` 保持原值和键集。两端复用新统计；Auto 为派单识别遍历参数仍可保留，不再自行累加。预检中未落盘的调用、模型阈值和提示均不进 JSONL 库。
- **验收**：`node --test pi-session-jsonl/test/turns.test.mjs context-meter/test/context-readout.test.mjs $A/test/{model-policy,model-safety}.test.mjs`。固定样本顶层 2、嵌套 3、合计 5，`details.calls` 重复不加，失败的已记录调用仍计入；缺字段、坏数组、旧 `tool_use`、fork 父历史和分支切换分别校验。两端对同一活跃分支的原始总数一致，展示阈值与策略不变。

### AU06

**独立联验，第一停点。只读复核，不顺手修代码。**

- **输入与交付**：拿 AU01–AU05 的合并候选，逐项给出通过、失败或未验。确认最小修复可单独保留；列出新 API 的消费者、现有依赖下限是否还可能解析到缺接口的旧包、后续发布先后顺序。
- **验收**：重跑[完整复现](auto-refactor.md#2-离线复现)及 AU01–AU05 命令，执行 `npm run typecheck`、`npm run contract`、`git diff --check`，核对 C8、C16、C23、C29、C38、C40。用隔离旧版或可逆测试替身证明丢字段、重复释放、重复计数三类错误能被测试抓到。必验失败退回原单，不放行第二批；与本轮无关的基线缺项单列，由主维护者裁决。

## 第二批：拆策略与副作用

### AU07

**把结算选择变成可表测的纯函数。**

- **写入**：拟建 `$A/src/policy/model-boundary.ts`、`$A/test/model-boundary.test.mjs`，改[原 atBoundary](../pi-auto-unified/pi-auto/src/units/session/model-policy.ts#L495)和 `$A/test/model-settle.test.mjs`。不调模型名单、阈值、文案或 `maxAutoContinue` 默认值。
- **交付**：宿主先归纳事实，纯函数返回单一动作及原因，适配层执行。涵盖不动作、被动预警、交接提醒、继续草稿、拒收纠错。保留两种事件时机、等待与主动续轮区别；不读环境、调用宿主、改状态或反向 import `units`。
- **验收**：`node --test $A/test/{model-boundary,model-settle,model-policy,model-policy-sdk}.test.mjs tests/contracts/handoff-retry.test.mjs`。覆盖预算线前/等于/后、未知上下文、待收工具结果、在途或失败子任务、手动短会话、显式 off、已有草稿与已提交交接。每个边界最多一个动作，等待提示不请求续轮；仅明确未派发且可纠错才补一次草稿。

### AU08

**按状态所有权拆分宿主适配，不重新发独立守卫。**

- **写入**：`$A/src/units/session/` 内的 `model-policy.ts`、`branch.ts`、`children.ts`、`standalone.ts` 和拟建的分支状态、输入来源、请求观察、可选守卫及命令模块；`$A/test/model-*.test.mjs`、[模型策略文档](../pi-auto-unified/pi-auto/docs/model-policy.md)。保持 `installModelPolicy` 调用面，不改主扩展清单。
- **交付**：将分支私有状态和请求私有状态分离，明确切分支、重载、切换模型时的清理。将可选守卫和默认计量分开；保留 `nestedCalls` 仅从出站副本剥离、终因观察和工具预检去重。禁止进程级单例替代现有宿主总线，保留策略入口与 Auto 的唯一结算权。
- **验收**：`node --test $A/test/model-*.test.mjs $C/test/model-policy.test.mjs tests/contracts/handoff-retry.test.mjs`。SDK 主入口、仅策略、正反两种双入口均只注册一次；默认守卫关闭、显式开启、子进程不加载通用控制、拒收后重新输入、已提交后不自动重交、回退后不沿用错误分支均通过。不得依赖真实模型、凭据或实际派单。

### AU09

**将开机完成播报实现移交 Boot。**

- **写入**：[原 boot-done](../pi-auto-unified/pi-auto/src/units/session/boot-done.ts)、`$A/extensions/pi-auto.ts`、`$A/src/units/session/switch.ts` 的接口接线、`$A/test/boot-done-broadcast.test.mjs`；`$O/package.json`、`$O/src/` 内播报模块、`$O/test/` 对应用例及包 README。
- **交付**：由 Boot 窄接口提供播报实现，Auto 只提交收工事实。保留启动标志、旧环境变量、幂等文件、文案上限、优先级、超时、不阻塞及失败释放认领。不得新增扩展入口、消息通道或 Boot → Auto 反向依赖。
- **验收**：`node --test $O/test/*.test.mjs $A/test/boot-done-broadcast.test.mjs $A/test/next-marker.test.mjs`。只用[假 CLI 或注入 sender](../pi-auto-unified/pi-auto/test/boot-done-broadcast.test.mjs#L19)。工具与命令显式 off 均可触发，同会话重载后不重复成功发送；非开机、on、status、内部清开关及普通退出不发送。缺 CLI、超时、失败均不改变 off，后续可重试。

### AU10

**工具和斜杠命令共享开关执行，保留不同展示。**

- **写入**：[switch.ts](../pi-auto-unified/pi-auto/src/units/session/switch.ts)、必要时同目录 `runtime.ts`、拟建 `$A/test/switch-parity.test.mjs`。旧别名保留给 AU13 评估，不在此单删除。
- **交付**：抽公共执行函数，统一开关、清场、marker、唤醒与播报的先后顺序。保留工具参数和 `details`、命令通知及内部控制接口。不要把显式 off 的副作用移入所有 `setKeepAlive(false)` 路径。
- **验收**：`node --test $A/test/{switch-parity,pi-auto,auto-wake,loop,next-marker,boot-done-broadcast}.test.mjs tests/contracts/auto-next-brief.test.mjs`。同输入下工具和命令状态一致；空闲 on 立即唤醒、忙时只置位，off 不唤醒；共享 timer 保留、BG 只停轮询。裸 off 仅清本人旧 marker，写入失败不误删，交接拒收清开关不误播报。

## 第三批：收窄公共依赖与兼容评估

### AU11

**分离 waiting 的推荐写入口，旧 ABI 继续可用。**

- **写入**：[Core 导出清单](../pi-auto-unified/pi-auto-core/package.json#L28)、对应 `.mjs` 和 `.d.mts`、`$C/README.md`、`$C/test/waiting-exports.test.mjs`。本单只验证消费者，不顺便批量改 Mailbox 或 Taskboard。
- **交付**：增加 `pi-auto-core/waiting` 显式出口，复用现有实现；根和 `/contract` 旧写入口保留兼容，`AUTO_API_VERSION`、锁、读写双轨、过期合并语义均不变。列出 [Mailbox](../pi-mailbox/src/delivery/pending.ts#L22) 和 [Taskboard](../pi-taskboard/src/core/tx.mjs#L2) 的迁移条件；`/runtime`、`/wake` 只评估，不机械增设。
- **验收**：`node --test $C/test/waiting-*.test.mjs $A/test/contract-{exports,liveness}.test.mjs $L/test/*.test.mjs pi-mailbox/test/waiting-queue.test.mjs pi-taskboard/test/offline-queue.test.mjs`。验证旧写新读、新写旧撤、无宿主加载、旧 `/contract` 仍能 `require()`，缺导出用例应失败。不得恢复已退役的 `pi-auto-unattended/contract`。

### AU12

**评估 pool-error 协议共用，不接管网关行为。**

- **写入**：只允许 `$A/test/model-safety.test.mjs`、其合成协议夹具和 `$A/docs/model-policy.md` 的对拍结论。[Auto 终因识别](../pi-auto-unified/pi-auto/src/policy/pool-error.ts)为被测面。网关侧只读公开协议或已获准的脱敏样本，不改邻仓、不连真实服务。
- **交付**：列 HTTP 头、JSON 错误码、SSE、最终失败文本、未知值与正常文本的映射表。明确每项是双方实测、文档预期还是缺证；给出保留本地实现、共用夹具或独立纯协议包的建议和触发条件。不得把网关重试、凭据读取或 Auto 续轮策略放入候选契约。
- **验收**：`node --test $A/test/{model-safety,model-policy,model-settle}.test.mjs`。覆盖八类终因、普通 400、认证失败、正文提及错误、部分输出、取消和下一请求重置。缺对端样本时标“跨仓未验”，不能把自造夹具称为双端一致；不新建 npm 包。

### AU13

**评估旧 `auto_switch(action:handoff)` 入口是否可退役。只读。**

- **输入与交付**：查[兼容分支](../pi-auto-unified/pi-auto/src/units/session/switch.ts#L126)、仓内调用和测试；只接受已授权、已脱敏的 `handoff-deprecated-alias` 按日聚合及覆盖说明。不读取生产日志正文。给出“保留 / 可另立删除单”的判定及迁移、回退方案。
- **验收**：`git grep -n -e 'handoff-deprecated-alias' -e 'action: "handoff"' -- pi-auto-unified pi-agent-handoff tests`，区分文档、测试和真实调用。连续 14 天覆盖完整、零命中、无仍需迁移的调用方才可建议退役；无材料或有空窗一律保留，不能把搜索未命中当运行期证据。此单不删代码。

### AU14

**最终验收。只读复核，按候选提交交付结论。**

- **交付**：核对 AU06 后的两条改动链、AU11 的 ABI 和 AU12/AU13 的评估结论。清点新增出口、受影响包、待协调依赖下限、未验证的安装组合、回退顺序。输出“可合入 / 需修正 / 证据不足”，单列“不应发布”的条件。
- **验收**：重跑 AU06 和 AU07–AU12 的相关测试，再运行下列离线检查。重点看 Auto 仍只有主、Boot、Lease 三个扩展入口；Timer/BG 仍能独立加载；无新增工具、守护进程或宿主依赖；旧 ABI 未删除。新接口消费者若仍可安装到旧依赖，必须列为发布阻塞，不能只凭 workspace 通过消项。

```bash
node --test $C/test/*.test.mjs $A/test/*.test.mjs $T/test/*.test.mjs $B/test/*.test.mjs \
  $O/test/*.test.mjs $L/test/*.test.mjs tests/contracts/*.test.mjs \
  context-meter/test/*.test.mjs pi-session-jsonl/test/*.test.mjs pi-agent-handoff/test/brief-compose.test.mjs
npm run typecheck
npm run contract
node scripts/check-catalog.mjs --check
git diff --check
git status --short
```

**停止条件**：验收通过只代表本地候选达到本批目标，不意味着已安装、已上线或获准发布。失败附最小复现退回原责任单；未获下一步授权时停止。
