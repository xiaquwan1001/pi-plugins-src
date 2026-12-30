# 任务分派清单：开发进度与 npm 发布解耦

**首批与第二批已完成本地验收；以下为原始分派记录，不是当前 CI 门禁。** 日常验证允许正常下载依赖，C2 的全链断网要求只用于[可选审计](../scripts/release/ci/README.md)。[设计报告](development-release-decoupling.md)中的实际发布、计时任务和生产升级仍须单独确认。

## 1. 调度表

路径均相对 [插件仓根](../package.json)。表中“负责人”是角色，不代表已占用某个会话。前置单须交付可复验的提交或补丁，不能只看口头进度。预算为每单第一次回报前的**分钟 / 工具调用数**，先到即回报，不自动续派。

| 单号 | 优先级 | 负责人及交付 | 前置单 | 预算 | 初态 |
|---|---|---|---|---|---|
| A0 | P0 | 主维护者：冻结输入和五份数据契约 | — | 25 / 20 | 可派 |
| A1 | P0 | 基线维护者：公开基线与本地体检 | A0 | 45 / 35 | 待前置 |
| B1 | P0 | 构建维护者：提交快照与可复现打包 | A0 | 60 / 45 | 待前置 |
| B2 | P0 | 测试环境维护者：依赖准备与临时 registry | A0 | 75 / 55 | 待前置 |
| A2 | P0 | 变更分析维护者：只读待发报告与选包 | A1、B1 | 60 / 45 | 待前置 |
| B3 | P0 | 消费者测试维护者：真实 Pi 单包安装 | B1、B2 | 75 / 55 | 待前置 |
| B4 | P0 | CLI 维护者：独立试用与回退 | A2、B3 | 50 / 40 | 待前置 |
| B5 | P0 | 首批验收人：A+B 断网联验与切换决定 | B4 | 45 / 35 | 待前置 |
| C1 | P1 | 本地门禁维护者：切换默认安装来源 | B5 | 45 / 35 | 待前置 |
| C2 | P1 | CI 维护者：消费者任务及全链取件审计 | B5 | 60 / 45 | 待前置 |
| D1 | P1 | 版本规划维护者：合并版本与冻结批次 | B5 | 60 / 45 | 待前置 |
| D2 | P1 | 发布验证维护者：最终产物和兼容矩阵 | C1、C2、D1 | 60 / 45 | 待前置 |
| D3 | P1 | 发布流程维护者：本地回执和断点续跑 | D2 | 60 / 45 | 待前置 |
| R0 | P1 | 独立复核人：回归、回退与试行交接 | D3 | 45 / 35 | 待前置 |

**派发顺序**：A0 →（A1、B1、B2）→（A2、B3）→ B4 → **B5 停点** →（C1、C2、D1）→ D2 → D3 → **R0 停点**。括号内仅表示依赖允许并行；同一检出只允许一个写者。没有合规的隔离副本就串行。B5 未通过不切默认；R0 通过也不触发公网发布。

## 2. 所有任务共用的边界

- 派发时给出绝对仓根、起始 SHA、前置单的冻结点与对应条目。`4abf8a59` 仅是报告的历史样本，不是要求切回的分支。先检查当前分支、工作树和同路径在途写者。未获释放不得覆盖已有改动；禁止操作其他会话的 worktree、邻仓、运行中 Hub 或共享服务。
- 只写各单列明的范围。下文 `L/` 统一指拟建的 `scripts/release/`，`T/` 指拟建的 `tests/release/`。新增文件名和命令是交付约定，不表示当前已存在。通过现有 [CLI](../bin/pi-plugins) 调用模块，不复制一套选包、打包或发布判据。共享入口由 A2 → B4 → D1 串行修改；`scripts/README.md` 由 C1 统一维护门禁入口，D2 补发布验收说明。
- 本轮只允许隔离本地验证。无公网 npm 写入、真实 stage/审批、打发布标签、推送、改生产配置或启动常驻服务。外网下载、安装工具或准备冷缓存需另行确认；前置不足回报具体缺项。验证所需的本地 registry 和临时消费者仅在已获准且依赖齐全时使用；不可继承真实凭据，不改全局 npm 配置。
- 开工先提交检查点：`基线 / 写入范围 / 可复现的失败或缺口 / 预计验收`。中途发现接口不符、需越界、依赖缺失或预算到点就停，交给主维护者裁决。不得自行扩大范围、派下游、绕过门禁或把跳过当通过。
- 结束回报：`单号 / 基线与交付 SHA 或补丁 / 变更文件 / 命令、退出码和证据 / 正例与负例 / 未验项与回退方式`。主维护者逐单复核差异及至少一个负例后放行。`0` 通过，`1` 失败，`77` 前置不足；测试框架内部 skip 也要列明。必验项未跑记“待验”，不能进下一停点。

## 3. 首批交付：查得清、装得上、退得回

### A0｜冻结输入和数据契约 · 报告 §1、§3.1

- **写入**：`L/records.mjs`、`T/records.test.mjs`、`T/fixtures/records/`。主维护者先记录本轮实际 SHA、已有改动和禁写路径，不把现场状态写进公开夹具。
- **交付**：固定 `baseline / snapshot / pending / batch / receipt` 的格式版本、包名键、摘要和引用规则；区分可清缓存、持久基线与回执。列出本机可用工具与缺项。约定已有测试夹具如何注入依赖，不要求预装 Verdaccio 才能跑纯逻辑单测。
- **验收**：`node --test tests/release/records.test.mjs`。有效记录往返后字段不丢；未知格式、同包冲突、越出快照目录的产物路径、摘要缺失均拒绝。向 A1、B1、B2 交付相同样本。

### A1｜建立每包基线 · 报告 §2、§3.1

- **写入**：`L/baseline.mjs`、[版本体检](../scripts/check-installed-versions.mjs)及[原测试](../scripts/check-installed-versions.test.mjs)、`T/baseline.test.mjs`。
- **交付**：本地导入、读取、导出；显式刷新只给候选差异，不默认改写已核实基线。区分源码、磁盘实装、候选摘要与公开回执；不据磁盘推断运行时。保留旧命令离线行为，不改 [registry.tsv](../registry.tsv)。
- **验收**：`node --test scripts/check-installed-versions.test.mjs tests/release/baseline.test.mjs`。无标签但有已核实摘要可判一致；元数据超时、未知提交、同号异摘要分别可辨；删掉缓存不丢基线，丢失基线不推断全量首发。默认无外部请求。

### B1｜按固定提交构建 · 报告 §4.1

- **写入**：`L/snapshot.mjs`、`T/snapshot.test.mjs`、`T/fixtures/pack/`；必要时仅提取[打包检查](../scripts/check-portability.mjs)的通用函数，保留现有命令语义。
- **交付**：根 workspaces → npm 包名与真实目录 → 仓外 `.tgz` 和只读 manifest。区分干净提交与 dirty 试验，隔离同号不同内容；兼容 npm 11 数组和 npm 12 对象输出。保留复现检查，说明生命周期脚本策略；对实际包内文件复用[扫描规则](../scripts/prepublish-scan.mjs)。
- **验收**：`node --test tests/release/snapshot.test.mjs`、`bash scripts/check-portability-selftest.sh`。相同提交重复构建 SRI 一致；同版本改内容后快照可区分；嵌套 workspace 可定位；漏文件、篡改压缩包或 dirty 转正式须失败。打包不写源码树、不动生产目录。

### B2｜准备依赖与本地 registry · 报告 §4.2–4.3

- **写入**：`L/registry/`、`T/registry.test.mjs`、`T/fixtures/registry/`。工具版本及依赖清单放本任务的工具目录，不给任何发布包加运行时依赖。
- **交付**：拆开一次性准备与日常启动；锁定 Verdaccio 版本、依赖材料及 SRI。覆盖仓外自有依赖、必要 peer 和第三方依赖。回环随机端口、独立 HOME/配置/存储，禁上游回源，提供启动、导入、请求证据及清理接口。记录依赖缺口，不自动联网补装。
- **验收**：`node --test tests/release/registry.test.mjs`。真实启动后从空客户端缓存按包名安装夹具；两实例同号异包互不污染，缺包不回源；启动失败、超时和正常结束均不遗留本任务进程。未准备材料报 77；运行中丢失本应存在的候选报 1。只有模拟服务通过不能交付 B3。

### A2｜只读待发报告 · 报告 §3、§4.5

- **写入**：`L/pending.mjs`、`T/pending.test.mjs`、[CLI](../bin/pi-plugins) 的 `pending` 子命令。复用[变更面选择器](../scripts/ci-changed.mjs)，不改变 CI 选择语义。
- **交付**：从每包基线算到指定提交，分别输出测试集、试装集、发布集及原因。支持 `unchanged / pending / deferred / blocked`、合并修复、撤销、依赖新接口和最低版本要求。未知差异不得自动选发；测试扩到全仓也不自动扩大发布集。
- **验收**：`node --test tests/release/pending.test.mjs scripts/ci-changed-selection.test.mjs`、`python3 bin/pi-plugins pending`。无网络、无版本文件修改。用报告 §3.2 的连续修复与回退夹具；再用固定历史样本和已核实的同版基线重放，仅 Auto 有内容差异。缺历史材料时分别报告夹具结果和实仓未验项。

### B3｜按真实用户路径安装 · 报告 §4.2–4.3

- **写入**：[干净安装检查](../scripts/check-clean-agent.mjs)、[mailbox 安装测试](../pi-mailbox/test/npm-install.test.mjs)、`T/clean-agent.test.mjs`。新增显式本地来源，暂不改默认入口。
- **交付**：接 B1 的实际压缩包与 B2 的 registry；两个独立环境分别仅装 `pi-mailbox`、`pi-auto-unattended`。核对请求、安装树、名称/版本/SRI、单份内部库、`pi list`、CLI 与 RPC，保留 presence、boot、lease 和资源过滤判据。手工解包与源码链接不能计作真实安装通过。
- **验收**：`node scripts/check-clean-agent.mjs --selftest`、`node --test tests/release/clean-agent.test.mjs`。跑真实 Pi；缺依赖、漏入口、同号旧包、错依赖下限、嵌套旧库、工作区软链混入各自须红。无网条件是禁外网、允许回环。确认测试前后生产配置与安装树无变化。

### B4｜试用和回退 · 报告 §4.4–4.5

- **写入**：`L/try.mjs`、`T/try.test.mjs`、[CLI](../bin/pi-plugins) 的 `try` 子命令。基于 A2 合入后的 CLI，不能覆盖 `pending`。
- **交付**：试用指定提交，返回快照 ID、加载证据、进入/退出方法；复用旧快照前重核身份和摘要。独立 agentDir、状态目录和资源过滤，不读取生产凭据；试用失败保留上次可用快照，不切换普通 Pi。
- **验收**：`node --test tests/release/try.test.mjs`、`python3 bin/pi-plugins try pi-auto-unattended --ref HEAD`，再以输出 ID 运行 `python3 bin/pi-plugins try --snapshot <id>`。实测 A → B → A 和失效 ID；关闭临时 registry 后能重开已装环境，生产 doctor 对源码路径的拒绝仍生效。

### B5｜首批停点 · 报告 §6–7

- **写入**：仅 `T/development-flow.test.mjs`；验收证据放仓外。由未编写 B3/B4 的复核人执行，不边验边改被测实现。
- **验收**：`node --test tests/release/development-flow.test.mjs`。固定同一组包含未发布修改的提交，禁外网、空客户端缓存，从构建、待发报告到两组独立安装、加载、回退跑通。记录实际装入的 SRI、请求目的地、缺包负例、生产未改和临时进程已退出的证据。额外复跑 `python3 bin/pi-plugins doctor --self-test --offline`。
- **决定**：给出“可以切默认 / 暂不切及原因”。缺真实 Pi、依赖材料、外连限制或来源证据均不能判通过。退回对应单处理；不得以公网重装替代。**此处可结束首批，不需要执行 C 或 D。**

## 4. 第二批：切换门禁与本地发布演练

### C1｜切换本地默认检查 · 报告 §2、§6–7

- **写入**：[默认门](../tools/verify.sh)、[发布面对拍](../scripts/check-release-face.sh)、[脚本索引](../scripts/README.md)、`T/verify.test.mjs`；如有必要同步[仓卫生检查](../scripts/check-repo-hygiene.mjs)。不改推送钩子的拦截强度。
- **交付**：默认传入本地来源，用当前待推提交验证。`--content` 比发布提交或已封存包，不再把开发 HEAD 当作正式版；公网诊断须显式选择。三态、超时与默认检查计数保持一致。保留一份可单独撤销的接线差异。
- **验收**：切换后才执行 `bash tools/verify.sh`；另跑 `node --test tests/release/verify.test.mjs`、`node scripts/check-repo-hygiene.mjs --selftest`。隔离测试模拟 [pre-push](../.githooks/pre-push) 输入，不真推送。有效本地候选通过；必验缺失返回 77 且拦截，候选错误返回 1，无公网兜底。

### C2｜CI 取件与消费者任务 · 报告 §4.3、§6

- **写入**：[CI 工作流](../.github/workflows/ci.yml)、`L/ci/`、`T/ci.test.mjs`。不改变 C1 管理的默认门，不改各功能包业务代码。
- **交付**：单设消费者任务，复用一次准备的可信依赖材料；核查根安装、矩阵、仓外自有包和测试子进程的实际取件路径。检查缓存键、空缓存、平台差异及缺件行为；未受信任的变更不得覆盖可信基线。普通 CI 不需要发布权限。
- **验收**：`node --test tests/release/ci.test.mjs scripts/ci-changed-selection.test.mjs`、`node scripts/ci-changed.mjs --selftest`。隔离执行 CI 等价命令，给出各阶段自有包公网 tarball 请求数为零的证据；移除依赖材料须明确阻断，不可吞 77。未获授权跑托管 CI 时标明“仅本地等价验收”，不得声称线上已绿。

### D1｜版本规划和冻结 · 报告 §3、§5

- **写入**：`L/plan.mjs`、`L/freeze.mjs`、`T/plan.test.mjs`、[CLI](../bin/pi-plugins) 的 `release plan` 子命令。版本写入仅限隔离演练副本。
- **交付**：按包合并版本级别、收紧必要下限、给出依赖顺序和暂缓原因。只读计划与写入候选分开；演练中固定最终提交与产物，绑定目标、标签、SRI 和验收证据。紧急批次只能从已发基线选择修复及必需依赖。
- **验收**：`node --test tests/release/plan.test.mjs`、`python3 bin/pi-plugins release plan --ref HEAD`。同包三次修复只建议一个版本；目录包不自动跟发；撤销后移除；循环依赖、未知基线或缺下限阻断相关包。冻结后新增提交不改变旧批次，修改关键输入使旧确认失效。

### D2｜最终安装和兼容矩阵 · 报告 §4.2、§5

- **写入**：`L/validate-batch.mjs`、`T/batch-install.test.mjs`、[脚本索引](../scripts/README.md)的发布验收说明。
- **交付**：使用 B1、B2、B3 的既有接口验收最终 `.tgz`；候选批外只允许已核实基线。覆盖首次安装、独立锁文件重放、最低声明版本和旧消费者升级，复核隐私、入口、依赖及必要跨仓契约。开发快照的绿灯不可复用为最终验收。
- **验收**：`node --test tests/release/batch-install.test.mjs`。在隔离环境演示“全仓开发快照能装、漏发必需库的正式组合失败”；补齐依赖、修正下限后通过。替换包体、混入未发依赖、旧消费者不兼容或必要契约未验均不能封存放行。

### D3｜逐包回执与中断续跑 · 报告 §5、§7

- **写入**：`L/receipt.mjs`、`L/rehearse.mjs`、`T/rehearse.test.mjs`。只接入本地 registry 和可控审批模拟器；禁止接入真实发布凭据或创建公网发布任务。
- **交付**：上传输入只能是 D2 验过的原件，逐包记录待批、待核实、已确认、冲突。依赖核实后才放行消费者；基线只按已确认回执推进。超时先查元数据与标签，不盲重传，不以下载重装作为发布确认。
- **验收**：`node --test tests/release/rehearse.test.mjs`。真实本地上传配合模拟等待：库已成功、消费者失败，重启后只补消费者；上传响应丢失但已入库不重复传；标签错误、同号异摘要、并发重入均不误报成功。断言回读阶段只有元数据请求，发布目标为公网时演练器拒绝执行。

### R0｜最终独立复核 · 报告 §6–7

- **写入**：仅仓外验收记录，回报主维护者。不得编辑被测代码、自行发布或启用定时任务。
- **验收**：在已准备的干净环境按顺序执行 `node --test --test-concurrency=1 tests/release/*.test.mjs`、`bash tools/verify.sh`，人工复核至少一条真实安装日志、一条错包失败、一条审批中断恢复和一次试用回退。确认无生产写入、无自有包公网拉取、无残留服务。必要项 77、CI 尚未实跑、真实公网发布未验须分列，不混为通过。
- **交付**：给出“继续试用 / 可申请首次正式窗口 / 暂停并回退”的结论、对应证据和未决条件。附四周记录模板：`周次 / 每包常规版本数 / 紧急包及原因 / 开发等待审批数 / 自有包公网取件数 / 已确认数与待核实数 / 试装发现问题 / 线上回归 / 最老待发天数`。窗口时间与真实公网执行由负责人另行确认。
