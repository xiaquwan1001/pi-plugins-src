# scripts/ —— 仓级判据与发布脚本入口索引

一行一条：这个目录里每个可执行入口「判什么 / 怎么跑 / 退出码」。`tools/verify.sh` 只按顺序调用其中相关项，
不自己重写判据。退出码统一三态：**0 全过 / 1 有 FAIL / 77 必验前置不足**。单腿内环境子项沿用 [gate-lib](gate-lib.sh) 口径；[默认门](../tools/verify.sh) 任一整腿 77 都不能通过，失败优先。

`bash tools/verify.sh` 默认 11 腿。先准备隔离环境、工作区依赖（含 TypeScript）、真实 Pi 和 [B2 本地材料](release/registry/)。工作树检查仍看本地；安装只验启动时的 HEAD，未提交改动不计入快照。[pre-push](../.githooks/pre-push) 对 origin/main 传 `--push-sha <完整 SHA>`，要求与 HEAD 一致且已跟踪文件及暂存区干净，结束再核对；1、77、超时都拦截。`node --test tests/release/verify.test.mjs` 在临时仓模拟标准输入，不推送。

| 入口 | 判什么 | 跑法 |
|---|---|---|
| `check-catalog.mjs` | `pi-plugins-ecosystem/catalog.json`（随包发布的数据）↔ 根 `workspaces` ↔ 各包 `package.json` 的对拍：双向全集、npm 名、家族内依赖、cli/skill 入口、summary 及 [registry](../registry.tsv) 退役状态 | `node scripts/check-catalog.mjs`（verify 腿）/ `--write` 只回填 npm 名并移除旧 version（不生成整份 catalog） |
| [pi-plugins](../bin/pi-plugins) | 本机清单、接线检查；沙箱用例覆盖对象来源、版本和作用域、退役残留与孤儿路径 | `python3 bin/pi-plugins doctor --self-test --offline`（不访问真实配置、不调模型）；`doctor --offline` 检查本机 |
| `check-portability.mjs` | 「别人的机器拿到这个包能不能跑」：P1 清单入口都在 tarball / P2 裸 import 都有声明（宿主包不许进 dependencies）/ P3 相对 import 不逃出包根 / P4 两次 `npm pack` 同 sha256 + tarball 无 node_modules·越界路径 / P5 每个 bin 在 `env -i` 下启动不崩；P6 只报 `/proc`、`process.platform` 的 caveat | `node scripts/check-portability.mjs`（verify 腿；`--json` 机读，`--only <dir>` 单包，`--root <dir>` 阴性控制用 fixture） |
| `check-portability-selftest.sh` | 上面那条门的**阴性控制**：好样本必须绿；未声明 import / 入口不在 tarball / 宿主包进 dependencies / bin 启动即崩 / 相对 import 逃出包根 五类坏值必须各自红在对应判据 | `bash scripts/check-portability-selftest.sh`（末行 `SUMMARY pass=6`） |
| [check-clean-agent.mjs](check-clean-agent.mjs) | 默认门用 [B1](release/snapshot.mjs) 固定提交双打包，再从回环 registry 独立安装 Mailbox 和 Auto，检查请求、锁、安装树、SRI、单份内部库、list、RPC、presence、boot 和 lease。缺工具/材料 77，坏候选 1；绝不回源 | `node scripts/check-clean-agent.mjs --local-snapshot <快照目录>`（两根）及 `--selftest`（阴性控制）。旧脚本**无参数直跑是公网诊断**，不是默认门，须单独授权 |
| `check-repo-hygiene.mjs` | 仓根卫生：`git ls-files -s` 无 120000 软链（防 `.githooks/pre-push`/`tools/verify.sh` 悬空回退）；`tools/verify.sh` 头注「默认 N 腿」↔ 实际默认 `run` 腿数一致（`--tests`/`--content` 条件腿不计入默认）；`--selftest` 临时假仓正/阴控（坏软链/腿数漂移/缺头注必红、干净必 0） | `node scripts/check-repo-hygiene.mjs`（verify 腿，在 cwd 仓根跑）/ `--selftest` |
| [check-release-face.sh](check-release-face.sh) | 默认离线核对 registry、软链、systemd 和清单。内容诊断只对 [已核实基线](release/baseline.mjs) 明确绑定该提交的包，以 B1 重打对拍版本与 SRI，不取开发树。缺基线 77，未绑定或不符 1 | `bash scripts/check-release-face.sh --offline`（默认门）/ `--tests` 逐包测试 / `--content <发布提交全 SHA>`（verify 同参）；仅显式追加 `--public` 才只读查询 npmjs 对应版本元数据，不下载 tarball |
| `prepublish-scan.mjs` | 发布面隐私/本机路径扫描（tarball 清单、`--scan-dir` 整树、`--self-test` 规则自测） | `node scripts/prepublish-scan.mjs [--strict] [--json]` |
| `private-patterns.mjs` | 上面那条扫描的**规则单一真源**（被 `prepublish-scan.mjs` 使用） | 不直接跑；`private-patterns.local.example.mjs` 是未跟踪的本机覆盖样例（复制成 `private-patterns.local.mjs`，已 gitignore，真实人名/私活名只许写这里） |
| `gate-lib.sh` | 三态断言原语（`ok`/`bad`/`skip`/`run_boxed`/`finish`） | `source` 用，不直接跑 |
| `ci-changed.mjs` | 变更面选择器：按改动文件算出要跑的 workspace 矩阵，并把改动包的直接/传递消费方纳入（manifest 缺失/损坏/循环时 fail-open 全量；`--selftest` 含阴性控制） | `node scripts/ci-changed.mjs`（CI changed job）/ `--selftest`（contract job）/ `--files a b`；反向依赖闭包测试 `node --test scripts/ci-changed-selection.test.mjs` |
| `ci-matrix.json` | CI workspace 矩阵唯一真源（pkg→cmd→apt；由契约门 C26 与根 `workspaces` 双向校验） | 不直接跑；`ci-changed.mjs` 读取 |
| `check-installed-versions.mjs` | 只读版本体检：workspace 源码版本 / 项目与 agentDir 磁盘实装 / 已发布版本三列对比，区分声明、磁盘、运行时 unknown，识别本地路径/缺失/嵌套/旧版与 monorepo 外部软链；不安装、不发布、不读凭据 | `node scripts/check-installed-versions.mjs [--json] [--root <dir>] [--project <dir>] [--agent-dir <dir>] [--published-cache <file>]`；`--check-published` 显式联网；测试 `node --test scripts/check-installed-versions.test.mjs` |
| `bench/bench-plugins.mjs` | 插件启动与登记开销基线：隔离 temp agentDir + 假宿主测静态加载耗时、工具说明字符数、事件监听/计时器；真实常驻面以独立子进程真实触发 `session_start`/定时器/心跳，输出活跃 timer、触发数、shutdown 清理、泄漏与是否阻塞退出（`residency-probe.mjs`）；不联网不启动模型，无法测量诚实标 n/a | `node scripts/bench/bench-plugins.mjs [--json] [--plugins a,b] [--runs N] [--residency-window-ms N]`；测试 `node --test scripts/bench/test/*.test.mjs` |
