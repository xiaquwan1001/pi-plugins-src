# scripts/ —— 仓级判据与一次性运维脚本的入口索引

一行一条：这个目录里每个可执行入口「判什么 / 怎么跑 / 退出码」。`tools/verify.sh` 只按顺序调用它们，
不自己重写判据。退出码统一三态（`scripts/gate-lib.sh` 的 `finish` 口径）：**0 全过 / 1 有 FAIL / 77 只有诚实 SKIP**。

| 入口 | 判什么 | 跑法 |
|---|---|---|
| `check-registration-matrix.mjs` | 各包「谁注册了什么」（tool/command/event/provider/skill/cli）↔ 台账 `.pi/responsibility/registration.tsv` 的**双向**差集 | `node scripts/check-registration-matrix.mjs --check`（默认；漂移 exit 1，细节走 stderr 带 `file:line`）/ `--write` 重生成台账数据行 / `--help` |
| `check-registration-matrix-selftest.sh` | 上面那个脚本的**阴性控制**：临时副本上「台账删一行」与「源码多一个 tool」都必须红，台账缺失必须 77 | `bash scripts/check-registration-matrix-selftest.sh`（末行 `negative control ok`） |
| `check-catalog.mjs` | `pi-plugins-ecosystem/catalog.json`（随包发布的数据）↔ 根 `workspaces` ↔ 各包 `package.json` 的**三边**对拍：双向全集、npm 名、版本、家族内依赖双向、summary 非空 | `node scripts/check-catalog.mjs`（verify 腿）/ `--write` 按 `package.json` 回填 npm+版本（summary/requires 仍由人裁定） |
| `check-portability.mjs` | 「别人的机器拿到这个包能不能跑」：P1 清单入口都在 tarball / P2 裸 import 都有声明（宿主包不许进 dependencies）/ P3 相对 import 不逃出包根 / P4 两次 `npm pack` 同 sha256 + tarball 无 node_modules·越界路径 / P5 每个 bin 在 `env -i` 下启动不崩；P6 只报 `/proc`、`process.platform` 的 caveat | `node scripts/check-portability.mjs`（verify 腿；`--json` 机读，`--only <dir>` 单包，`--root <dir>` 阴性控制用 fixture） |
| `check-portability-selftest.sh` | 上面那条门的**阴性控制**：好样本必须绿；未声明 import / 入口不在 tarball / 宿主包进 dependencies / bin 启动即崩 / 相对 import 逃出包根 五类坏值必须各自红在对应判据 | `bash scripts/check-portability-selftest.sh`（末行 `SUMMARY pass=6`） |
| `check-release-face.sh` | `registry.tsv` 声称的发布面在这台机器/这份源码上成不成立（legacy 软链、systemd 单元、npm 段 ↔ `package.json`）；`--content` 另证「同版本号内容 = npm tarball」 | `bash scripts/check-release-face.sh --offline`（verify 腿）/ `--tests` 再加用例数对账 / `--content` 联网对拍 tarball（verify `--content`） |
| `check-install-surface.mjs` | 安装面门：`registry.tsv` install 列 / `README.md` / `settings.json` / `mcp.json` / `~/.pi/agent/bin`·`~/.local/bin` 软链 / systemd 生效行都不许指向本地工作区；settings 里本仓包必须是 `npm:<pkg>@<与 package.json 同版>`；`--selftest` 带 8 类坏夹具阴性控制 | `node scripts/check-install-surface.mjs`（verify 腿；缺 settings.json 诚实 SKIP 77）/ `--selftest`（verify 腿）/ `--root <dir> --agent-dir <dir> --home <dir>`（阴性控制用） |
| `check-night-ops.mjs` | 夜间工作服务（双机接力+无人值守）plugin/systemd 运维面只读盘点：repo 13 包与发布状态、宿主 settings/npm/CLI/linger/unit、可选 `--tablet`（ssh elden 只读）的 pi/settings/npm/relay/hub/litellm/handoff-watch/taskboard 单元与 RTC 硬口径（OnCalendar+Persistent=false+After=network-online.target）；`--selftest` 8 条阴性控制 | `node scripts/check-night-ops.mjs`（repo+宿主；有 FAIL rc=1）/ `--tablet --json`（只读连平板）/ `--selftest`；口径见 `docs/night-ops.md` |
| `prepublish-scan.mjs` | 发布面隐私/本机路径扫描（tarball 清单、`--scan-dir` 整树、`--self-test` 规则自测） | `node scripts/prepublish-scan.mjs [--strict] [--json]` |
| `private-patterns.mjs` | 上面那条扫描的**规则单一真源**（被 `prepublish-scan.mjs` 与导出脚本共用） | 不直接跑；`private-patterns.local.example.mjs` 是未跟踪的本机覆盖样例（复制成 `private-patterns.local.mjs`，已 gitignore，真实人名/私活名只许写这里） |
| `gate-docs.sh` | 随包发布的非主 README 的 `.md`（`package.json.files ∩ 磁盘`，排除包根 `README.md`/`CHANGELOG.md`）A/B/C 判据：A 外部前置声明 / B `PI_*` 默认值有文档 / C 无本机绝对路径与裸相对路径（含锚名定义） | `bash scripts/gate-docs.sh`（verify 腿；`--list` 列清单；0 全过 / 1 有 FAIL / 77 清单为空） |
| `docs-manifest.sh` | 生成上面那条门的随包 `.md` 清单（不手抄，避免第二真源；被 `gate-docs.sh` source） | `bash scripts/docs-manifest.sh` 打印清单（清单为空 exit 3）；被 `gate-docs.sh` source 取 `manifest_rows` / `manifest_abs_files` |
| `gate-lib.sh` | 各批 `gate.sh` 共用的三态断言原语（`ok`/`bad`/`skip`/`run_boxed`/`finish`） | `source` 用，不直接跑 |
| `export-public-snapshot.sh` | 把 HEAD 导出成可公开的干净快照（无历史、无本机路径、无内部计划/归档） | `bash scripts/export-public-snapshot.sh <输出目录>` |
| `push-public-snapshot.sh` | 导出快照 → 幂等判树 → 以 fast-forward 提交推到公开仓 `pi-plugins-src`（**免费 CI 的落点**：私有仓 Actions 额度到顶后 private/公开的重活分工见 `.github/workflows/ci.yml` 文件头） | `bash scripts/push-public-snapshot.sh [--dry-run]`；由 `.githooks/pre-push` 在推 `main` 到 `origin` 前自动调用（逃生：`PI_SNAPSHOT_SKIP=1`） |
| `npm-retire-deps-chain.sh` | 依赖边清链（撤掉「声明过退役包」的依赖方版本，退役包才撤得掉） | 见脚本头注释；一次性运维，不在 verify 里 |
| `cleanroom/check-clean-install.sh` | 干净容器从 npm registry 装发布包，验「装得上 + 加载得了 + 依赖齐全 + bin 可执行」四条判据 | `bash scripts/cleanroom/check-clean-install.sh [pkg...]`（退出码 0 全 PASS / 1 有 FAIL / 2 环境不成立；容器 `node:22-bookworm-slim`） |

## 注册面台账（`.pi/responsibility/registration.tsv`）

- 为什么单独一张表而不进 `registry.tsv`：`registry.tsv` 是**发布面/机器布局**的 SSOT，注册面是**代码职责**的 SSOT，
  混在一起就有两个 SSOT 同一张表（`build.py` 只读前 9 列）；而且这张表要能单独机检（双向差集 + `file:line` 漂移 WARN）。
- 列：`package / entry / kind / name / file:line / status`；列义写在 tsv 首部注释里。
- 判据口径：键 = `package + kind + name`；`file:line` 的行号**不作判据**（只 WARN 路径漂移）；
  源码里一个注册都没有的包记 `kind=none` + `status=no-surface`（诚实记「无」，不是假绿）。
- 红线：**改注册面必须改这张表**（`--check` 双向差集，两条都 exit 1）。`--write` 只重写数据行，首部注释原样保留。
- 仓外事实（`~/.pi/agent/settings.json` 登记了哪些包、`mcp.json`、systemd unit）**不参与机检**，只写在 tsv 首部注释里备忘。
