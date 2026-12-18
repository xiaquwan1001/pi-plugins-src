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
| `prepublish-scan.mjs` | 发布面隐私/本机路径扫描（tarball 清单、`--scan-dir` 整树、`--self-test` 规则自测） | `node scripts/prepublish-scan.mjs [--strict] [--json]` |
| `private-patterns.mjs` | 上面那条扫描的**规则单一真源**（被 `prepublish-scan.mjs` 与导出脚本共用） | 不直接跑；`private-patterns.local.example.mjs` 是未跟踪的本机覆盖样例（复制成 `private-patterns.local.mjs`，已 gitignore，真实人名/私活名只许写这里） |
| `gate-lib.sh` | 各批 `gate.sh` 共用的三态断言原语（`ok`/`bad`/`skip`/`run_boxed`/`finish`） | `source` 用，不直接跑 |
| `export-public-snapshot.sh` | 把 HEAD 导出成可公开的干净快照（无历史、无本机路径、无内部计划/归档） | `bash scripts/export-public-snapshot.sh <输出目录>` |
| `push-public-snapshot.sh` | 导出快照 → 幂等判树 → 以 fast-forward 提交推到公开仓 `pi-plugins-src`（**免费 CI 的落点**：私有仓 Actions 额度到顶后 private/公开的重活分工见 `.github/workflows/ci.yml` 文件头） | `bash scripts/push-public-snapshot.sh [--dry-run]`；由 `.githooks/pre-push` 在推 `main` 到 `origin` 前自动调用（逃生：`PI_SNAPSHOT_SKIP=1`） |
| `npm-retire-deps-chain.sh` | 依赖边清链（撤掉「声明过退役包」的依赖方版本，退役包才撤得掉） | 见脚本头注释；一次性运维，不在 verify 里 |
| `plugin-review.mjs` | **定期巡检（不进门禁）**：A 用量统计（扫 `<agent dir>/sessions` 的 toolCall / 命令位置 bin / `【pi:source】` 注入 / write-guard 拦截 + 各包账本 audit.log·mailbox logs·wechat gateway.log·taskboard board.db·session-integrity 状态，7d/30d 窗口，增量缓存）→ 优化建议；B 结构评估（复用 check-portability + README 主题 + `package.json` files / workspace 依赖↔实际 import / 入向消费者 / 重复实现候选 / 注册面与 `docs/ownership.md` 覆盖 / 多 handler 事件 / exports 子路径↔消费者 / 零消费出口 / `export *` / 版本常量）。报告写 `~/.local/state/plugin-review/latest.md`（周更 timer 见 `~/.config/systemd/user/plugin-review.timer`） | `node scripts/plugin-review.mjs`（默认 all；`--mode usage|structure`、`--json`、`--no-write`、`--days N`、`--report-dir DIR`）/ `--selftest`（会话抽取+结构夹具阴/阳性控制+portability 失败注入；`PI_PLUGIN_REVIEW_PORTABILITY_SCRIPT` 可覆盖结构侧调用的 portability 脚本，缺省 `scripts/check-portability.mjs`；exit 0=报告生成 / 77=非 monorepo SKIP / 1=内部异常） |

## 注册面台账（`.pi/responsibility/registration.tsv`）

- 为什么单独一张表而不进 `registry.tsv`：`registry.tsv` 是**发布面/机器布局**的 SSOT，注册面是**代码职责**的 SSOT，
  混在一起就有两个 SSOT 同一张表（`build.py` 只读前 9 列）；而且这张表要能单独机检（双向差集 + `file:line` 漂移 WARN）。
- 列：`package / entry / kind / name / file:line / status`；列义写在 tsv 首部注释里。
- 判据口径：键 = `package + kind + name`；`file:line` 的行号**不作判据**（只 WARN 路径漂移）；
  源码里一个注册都没有的包记 `kind=none` + `status=no-surface`（诚实记「无」，不是假绿）。
- 红线：**改注册面必须改这张表**（`--check` 双向差集，两条都 exit 1）。`--write` 只重写数据行，首部注释原样保留。
- 仓外事实（`<agent dir>/settings.json` 登记了哪些包、`mcp.json`、systemd unit）**不参与机检**，只写在 tsv 首部注释里备忘。
