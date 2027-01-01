# scripts/ —— 仓级判据与发布脚本入口索引

一行一条：这个目录里每个可执行入口「判什么 / 怎么跑 / 退出码」。`tools/verify.sh` 只按顺序调用其中相关项，
不自己重写判据。退出码统一三态：**0 全过 / 1 有 FAIL / 77 必验前置不足**。单腿内环境子项沿用 [gate-lib](gate-lib.sh) 口径；[默认门](../tools/verify.sh) 任一整腿 77 都不能通过，失败优先。

`bash tools/verify.sh` 默认 11 腿。先准备工作区依赖（含 TypeScript）和 PATH 中的 Pi；首次运行 `node scripts/release/registry/consumer.mjs` 准备[消费者依赖](release/registry/)，允许 npm 下载。普通 [CI](release/ci/) 自动准备，不要求预置离线归档。工作树检查仍看本地；安装只验启动时的 HEAD，未提交改动不计入快照。[pre-push](../.githooks/pre-push) 对 origin/main 传 `--push-sha <完整 SHA>`，要求与 HEAD 一致且已跟踪文件及暂存区干净，结束再核对；1、77、超时都拦截。`node --test tests/release/verify.test.mjs` 在临时仓模拟标准输入，不推送。

## 最终产物验收

[validate-batch.mjs](release/validate-batch.mjs) 独立于开发门，不审批、不发布。仅在获准的一次性断网沙盒（私有 HOME、临时目录、PID、仅回环网络）运行 `node --test tests/release/batch-install.test.mjs`。须已有 B2 锁定工具、Node 24+、npm、TypeScript 和相应 Pi 宿主；只用可信源码、完整基线和审过的行为样例。入口示例见[实装测试](../tests/release/batch-install.test.mjs)。

1. 从 [D1](release/freeze.mjs) 的 `prepareCandidate` 保留候选目录与独立 `candidateId`。`await validateBatch({candidate, candidateId, baseline, baselineFiles, probes})`：`baselineFiles` 是原基线每个 npm 名到普通 `.tgz` 文件的映射，逐件验证包名、旧版本和 SRI。已核实的独立仓消费者须在 D1 规划前列入 baseline。不能在 D2 补改基线。`probes` 按非 Pi 根 npm 名给 `{method, args, expected}`（导出函数名、JSON 参数数组、期望 JSON 返回值），覆盖入批包和基线中直接或传递依赖它们的旧消费者。不接受回调或验收状态。维护者负责核对基线是否收全、样例是否代表实际契约；未知消费者不会被自动发现。
2. [B2](release/registry/) 逐根空缓存装最终组合，再用独立目录和缓存 `npm ci` 重放消费者锁。核对回环请求、双锁、依赖和文件；对每个候选另装其直接运行依赖的精确下限。旧消费者先按基线安装并执行；再加入候选，在原项目 `npm update` 保留旧根，复核依赖确实升级并再次执行。跨仓至少一个受影响的旧消费者，实调对照基线、最终首次安装和升级结果，核对闭包实际加载。Pi 根另将同一组合制成一次性非正式 [B1](release/snapshot.mjs) 视图，交 [B3](check-clean-agent.mjs) 独立安装和验宿主、RPC 等（不把 npm ci 目录当 Pi 安装）。入批原件的 B1 扫描须完整且无未决发现，对逐文件一致的安装内容复扫和执行可移植性检查；诊断重打不作交付。
3. 成功返回 `result = {draft, confirmationDigest, acceptance, artifacts}`（0）；异常 `exitCode` 为 77（缺料、缺样例等）或 1（不符），均不可封存。完整六项报告保留 `result.acceptance`，摘要在 draft 内。复核后独立保存确认值，同进程 `sealValidatedBatch(result, confirmationDigest)` 返回 `{batch, artifacts, snapshot}`；只准 D3 使用按序的 `artifacts` 中的 `file` 原件，**不能用 snapshot 全仓清单选包**。重启用 [verifyFrozenBatch](release/freeze.mjs) 给 `{batch, confirmationDigest, baseline, snapshotDir: candidate.snapshotDir}`，每次使用前对原基线与原件复验。调用方持有并最终清理 `candidate.directory`。摘要不代替可信执行或审批。

试行边界：仅 `latest`、非作用域稳定版本、精确或 `>=` 或完整正主版本 `^M.m.p`、每名一版、无安装/构建钩子。收紧 `^1.0.0` 不会放宽到 2.x。下限只能是本批或基线精确版本，不拿新版本替代。拒绝未知 peer、可选运行依赖、循环、缺跨仓样本、无法调用或未覆盖的组合。不允许宿主包体回源。

**Taskboard**：`node scripts/check-clean-agent.mjs --local-snapshot <目录> pi-taskboard` 单独验证开发快照。仅其依赖树在批次 npm 安装、重放、升级时沿用 Pi 的 `--legacy-peer-deps`；核对 Taskboard 与报告服务的宿主范围，`typebox` 由真实 Pi 提供，不装可选 peer/handoff。每次独立建临时草稿、回读、检查只读契约 v2 / 库 v11 和唯一的 `/board`。依赖它的 Node 读端另验自身 API 和实际加载的包。

完整基线含尚不支持的 Pi 入口时，`validateBatch` **仍然阻断**。同一断网沙盒可对仅含 Taskboard 的 D1 候选调用 `checkTaskboardInstall({candidate, candidateId, baseline, baselineFiles})`：用原件和基线依赖实装、复扫、重放锁及加载，返回 `diagnosticOnly: true`，不能封存。下限与旧读端升级的[隔离回归](../tests/release/batch-install.test.mjs)使用历史 Git 源码和独立测试仓，不代替已发布依赖、真实跨仓验收或审批。

## 入口索引

| 入口 | 判什么 | 跑法 |
|---|---|---|
| `check-catalog.mjs` | `pi-plugins-ecosystem/catalog.json`（随包发布的数据）↔ 根 `workspaces` ↔ 各包 `package.json` 的对拍：活跃项双向全集、npm 名、家族内依赖、cli/skill 入口、summary 及 [registry](../registry.tsv) 退役状态 | `node scripts/check-catalog.mjs`（verify 腿）/ `--write` 只回填 npm 名并移除旧 version（不生成整份 catalog） |
| [pi-plugins](../bin/pi-plugins) | 本机清单、接线检查；沙箱用例覆盖对象来源、版本和作用域、退役残留与孤儿路径 | `python3 bin/pi-plugins doctor --self-test --offline`（不访问真实配置、不调模型）；`doctor --offline` 检查本机 |
| `check-portability.mjs` | 「别人的机器拿到这个包能不能跑」：P1 清单入口都在 tarball / P2 裸 import 都有声明（宿主包不许进 dependencies）/ P3 相对 import 不逃出包根 / P4 两次 `npm pack` 同 sha256 + tarball 无 node_modules·越界路径 / P5 每个 bin 在 `env -i` 下启动不崩；P6 只报 `/proc`、`process.platform` 的 caveat | `node scripts/check-portability.mjs`（verify 腿；`--json` 机读，`--only <dir>` 单包，`--root <dir>` 阴性控制用 fixture） |
| `check-portability-selftest.sh` | 上面那条门的**阴性控制**：好样本必须绿；未声明 import / 入口不在 tarball / 宿主包进 dependencies / bin 启动即崩 / 相对 import 逃出包根 五类坏值必须各自红在对应判据 | `bash scripts/check-portability-selftest.sh`（末行 `SUMMARY pass=6`） |
| [check-clean-agent.mjs](check-clean-agent.mjs) | 默认门用 [B1](release/snapshot.mjs) 固定提交双打包，再从回环 registry 独立安装 Mailbox 和 Auto，检查请求、锁、安装树、SRI、单份内部库、list、RPC、presence、boot 和 lease。缺工具/材料 77，坏候选 1；绝不回源 | `node scripts/check-clean-agent.mjs --local-snapshot <快照目录>`（默认两根，可单选 Taskboard）及 `--selftest`（阴性控制）。旧脚本**无参数直跑是公网诊断**，不是默认门，须单独授权 |
| `check-repo-hygiene.mjs` | 仓根卫生：`git ls-files -s` 无 120000 软链（防 `.githooks/pre-push`/`tools/verify.sh` 悬空回退）；`tools/verify.sh` 头注「默认 N 腿」↔ 实际默认 `run` 腿数一致（`--tests`/`--content` 条件腿不计入默认）；`--selftest` 临时假仓正/阴控（坏软链/腿数漂移/缺头注必红、干净必 0） | `node scripts/check-repo-hygiene.mjs`（verify 腿，在 cwd 仓根跑）/ `--selftest` |
| [check-release-face.sh](check-release-face.sh) | 默认离线核对 registry、软链、systemd 和清单。内容诊断只对 [已核实基线](release/baseline.mjs) 明确绑定该提交的包，以 B1 重打对拍版本与 SRI，不取开发树。缺基线 77，未绑定或不符 1 | `bash scripts/check-release-face.sh --offline`（默认门）/ `--tests` 逐包测试 / `--content <发布提交全 SHA>`（verify 同参）；仅显式追加 `--public` 才只读查询 npmjs 对应版本元数据，不下载 tarball |
| `prepublish-scan.mjs` | 发布面隐私/本机路径扫描（与可移植性检查共用[批量打包](release/snapshot.mjs)，只预览一次；`--scan-dir` 整树和 `--self-test` 规则自测不打包） | `node scripts/prepublish-scan.mjs [--strict] [--json]` |
| `private-patterns.mjs` | 上面那条扫描的**规则单一真源**（被 `prepublish-scan.mjs` 使用） | 不直接跑；`private-patterns.local.example.mjs` 是未跟踪的本机覆盖样例（复制成 `private-patterns.local.mjs`，已 gitignore，真实人名/私活名只许写这里） |
| `gate-lib.sh` | 三态断言原语（`ok`/`bad`/`skip`/`run_boxed`/`finish`） | `source` 用，不直接跑 |
| `ci-changed.mjs` | 变更面选择器：按改动文件算出要跑的 workspace 矩阵，并把改动包的直接/传递消费方纳入（manifest 缺失/损坏/循环时 fail-open 全量；`--selftest` 含阴性控制） | `node scripts/ci-changed.mjs`（CI changed job）/ `--selftest`（contract job）/ `--files a b`；反向依赖闭包测试 `node --test scripts/ci-changed-selection.test.mjs` |
| `ci-matrix.json` | CI workspace 矩阵唯一真源（pkg→cmd→apt；由契约门 C26 与根 `workspaces` 双向校验） | 不直接跑；`ci-changed.mjs` 读取 |
| `check-installed-versions.mjs` | 只读版本体检：workspace 源码版本 / 项目与 agentDir 磁盘实装 / 已发布版本三列对比，区分声明、磁盘、运行时 unknown，识别本地路径/缺失/嵌套/旧版与 monorepo 外部软链；不安装、不发布、不读凭据 | `node scripts/check-installed-versions.mjs [--json] [--root <dir>] [--project <dir>] [--agent-dir <dir>] [--published-cache <file>]`；`--check-published` 显式联网；测试 `node --test scripts/check-installed-versions.test.mjs` |
| `bench/bench-plugins.mjs` | 插件启动与登记开销基线：隔离 temp agentDir + 假宿主测静态加载耗时、工具说明字符数、事件监听/计时器；真实常驻面以独立子进程真实触发 `session_start`/定时器/心跳，输出活跃 timer、触发数、shutdown 清理、泄漏与是否阻塞退出（`residency-probe.mjs`）；不联网不启动模型，无法测量诚实标 n/a | `node scripts/bench/bench-plugins.mjs [--json] [--plugins a,b] [--runs N] [--residency-window-ms N]`；测试 `node --test scripts/bench/test/*.test.mjs` |
