# PLAN — 硬编码 / 本机数据 查漏补缺（2026-12-09，第 8 轮）

## 背景

第 7 轮已收口（`.pi/plans/plugin-audit-round7-20261209/REPORT.md`）：85/0 门、契约门 27/0、12 包测试全绿。
上一轮完成「自研插件边界 + 互相通信」修整；`pi-hub` 侧已完成服务与自研插件的解耦（0.22.x：依赖 125 → 5 包，
只留 `pi-mailbox` / `pi-session-integrity` 两个 contract 缝）。本轮只做一件事：

> **查漏补缺**：插件源码、门禁、日志文档、打包发布内容里是否还残留硬编码与本机数据。

不重做第 7 轮已判「明确不做」的 6 条（见第 7 轮 REPORT §3），也不动 `escapeMode` / kit 代码冻结面。

## 口径（什么算「硬编码 / 本机数据」）

| 类 | 例子 | 公开面（tarball / 快照）应等于 |
|---|---|---|
| H1 家目录/绝对路径 | `/home/xuqianhui/...`、`~/pi-plugins/...`、`~/.cache/pi-hub/uploads` | 参数化（env / `os.homedir()` / `%h`），文档用 `<home>` / `<agent dir>` |
| H2 个人标识 | 真实姓名、邮箱、手机号、wxid、GitHub handle、session id、pid | 无（LICENSE 署名与 npm author 是刻意公开的，单独白名单） |
| H3 主机/网络 | 主机名、LAN IP、`127.0.0.1:<port>` 代理口、设备型号/serial/AVD 名 | 无（通用 localhost 默认端口可论证保留） |
| H4 本机私活耦合 | `~/pi-hub-suite`、`pi-hub` 内部路径/env 名、`~/work/<repo>`、`~/*-suite` | 只保留**契约**（写进 contract.md 的 env / 目录名）；偶然依赖要改 |
| H5 不可移植门禁假设 | gate 硬设 `$HOME`、必读 `settings.json`、依赖 systemd/网络且不 SKIP | 三态：过 / 红 / 诚实 SKIP |

「本机数据」也包括**生成物**：`README.md`、`sessions.md`、`registry.tsv` 里由 `build.py` 拼进去的
`/home/...` 绝对路径；这类要么在生成时通用化，要么明确登记为「本机 SSOT，只进私有仓」。

## Lane 表（L0 只写本文件 + 派单 + 裁定）

| lane | 面 | 边界（只读） | gate / 产出 |
|---|---|---|---|
| A1 | 12 个 workspace 的源码/测试/扩展入口/包内 docs | 不改任何文件；只写 `lanes/A1/FINDINGS.md` | H1–H4 逐条 file:line + 复现命令 |
| A2 | `scripts/*`、`bin/pi-plugins`、`build.py`、`.github/workflows/ci.yml`、`.pi/plans/*/gate.sh`、`scripts/gate-lib.sh` | 只读；临时沙箱只放 `/tmp`；只写 `lanes/A2/FINDINGS.md` | H5：每条 gate 在陌生 `HOME` 下的实测 rc + 假绿嫌疑 |
| A3 | 根 `README.md`、`sessions.md`、`registry.tsv`、`.pi/memory/*`、`.pi/plans/*/{PLAN,REPORT,LANE}.md`、各包 README/CHANGELOG/docs | 只读；只写 `lanes/A3/FINDINGS.md` | H1–H3：哪些会随公开面泄漏 + 分类统计 |
| A4 | 打包发布面：`npm pack --dry-run --json` × 12、`files` 字段、package.json 元数据、`scripts/prepublish-scan.mjs`、`scripts/export-public-snapshot.sh` | 只读源码；pack 只落 `/tmp`；只写 `lanes/A4/FINDINGS.md` | 规则缺口清单 + **阴性控制**（构造样例各 1 条，证明现在拦不住 / 拦得住） |

## 依赖与资源

- 四条 lane 互不冲突（各自只写自己目录），可并行；无 build 资源槽需求（pack 是 dry-run，不并发链接）。
- 派发模型一律 `custom.ustc-pool/*`；标签只用 researcher（只读审计）。
- L0 裁定后进 wave B（w1–w4 worker，文件互斥），改动面 = 各 lane 采纳项 + 新判据/用例。

## 验收（本批门）

`bash .pi/plans/hardcode-audit-20261209/gate.sh --lane all`：

- `A:scan` 发布面扫描 block=0（现有基线，已 0）
- `A:snapshot` 真跑一次公开快照导出到 `/tmp`，扫描闸门必须 rc=0（覆盖 H1/H2/H4 端到端）
- `A:foreign-home` `HOME=/tmp/<空>` 下 `scripts/check-release-face.sh --offline` 不得 FAIL（只许过/诚实 SKIP）
- `A:no-host-literals` 12 个包目录（排除测试 fixture 白名单）无 `/home/<real user>`、真实邮箱/手机号、LAN IP
- `S:*` 扫描器阴性控制：每条新增规则都有「注入坏值 ⇒ 红」自测（A4 提供样例，w 落地）

## L0 裁定（wave A 回执后，2026-12-09）

回执：A1 19 条（P1×3/P2×7/P3×9）· A2 14 条（P1×5/P2×6/P3×3）· A4 13 缺口 + 13 条 finding · A3 见后补。
hub 侧已就两个跨仓点回复（mailbox 往返 2 条）：① 附件白名单**双根**（旧 `~/.cache/pi-hub/uploads` + 新
`<agentDir>/uploads`），待 hub 下版显式 export env 后再单源；② `PI_HUB_BOOT=1` 是 hub 唯一 boot 标记，加进判据。

### 采纳（→ wave B）

| 来源 | 采纳动作 | lane |
|---|---|---|
| A1-01/02/03/04/05 | 6 张 `docs/demo.png` 用 `HOME=/tmp/demo*` + 最小 `PI_CODING_AGENT_DIR` 经 `.pi/bin/term-shot.py` 重渲染；OCR 判据进本批门 | w4 |
| A1-06 | `state.test.mjs` 真 bot 账号/游标换同结构假值 | w3 |
| A1-07 | 删 `pi-file-write-guard/.gitlab-ci.yml`（CI matrix 已覆盖） | w3 |
| A1-08 | 双根白名单（hub 已确认）+ `contract.md` 登记 + 用例 | w3 |
| A1-09/10/11/13/14/15/16/17/18/19 | 文档/注释去本机数据与私活名（`pi-hub` 部署细节→「由启动方配置」、`hubSlug` 默认 `inbox`、`boot-agents/nudge.sh` 中性化、私有 pool 名/会话规模计数/本机安装布局删除） | w3 |
| A1-12 | 注释改陈述本包判据 + `PI_HUB_BOOT` 进 `isBootSession`（hub 已确认生产者） | w3 |
| A2-01/02/03 | 本批门「目标缺失/工具缺失」→ 显式 SKIP 或 FAIL，不许静默 PASS；`S:` 段三态 | w2（门）/L0（本批门） |
| A2-04 | `FOREIGN` 判据从「有无 settings.json」改成「registry 路径是否指向本 checkout」 | w1 |
| A2-05/10 | `bin/pi-plugins` 的 `ROOT` 由脚本位置推导；monorepo 门 `B:registry` 对 CLI 指向别处判 SKIP | w2 |
| A2-06 | `plugin-audit-20261208` 的 hub lane：无 `$HUB` 统一 SKIP | w2 |
| A2-07 | 三处门禁硬默认改成自推路径 / `PI_HUB_DIR` + SKIP | w2 |
| A2-08 | `gate-lib.sh` 增 `hasgrep_code`（排除纯注释命中），修 cooperation-fix:50 | w2 |
| A2-09 | 快照导出：按 `run:` 内容删内部 step；导出后断言无 `.pi/plans`；模式串单一真源 | w1 |
| A2-11 | `build.py` 的 `/home/xuqianhui(1001)` 提为常量 + README 标注「本机生成物」 | w4 |
| A2-12 | `gate-lib`/发布面门的日志名带 `$$` + 尊重 `TMPDIR` | w2 |
| A2-13 | `plugin-cooperation-p2` 两条过期判据更新到现符号（否则 `--lane all` 长期红） | w2 |
| A2-14 | 8 个取证脚本改相对 import（不再写死 `/home/<u>/pi-plugins`） | w2 |
| A4-01/G-01/02 | `agentDir` 从「任意子路径 advisory」改白名单，白名单外升 block | w1 |
| A4-02/G-09 | `~/.cache/<私有名>` 判 block；`~/.cache/pi-hub/uploads` 进显式契约白名单 | w1 |
| A4-03/04/07/08 | mcp 补 LICENSE；context-meter/web-search `files` 补 `docs`；补 `author`；path-test 规则扩到 `*.test.*` | w3 |
| A4-05/G-07 | 11 份 LICENSE 署名统一 `Qianhui Xu`；`xuqianhui`/`Qinghuan` 判 block；export 的 LICENSE 白名单收窄为精确行 | w3（署名）/w1（规则） |
| G-03/04/05/06/08/10/11/12/13 | 拼接家目录、`os.homedir()` 拆凭据、wxid、四段私网 IP、真实 UUID、`*-suite` 绝对路径、`$HOME/work*` 变体、`publishConfig.registry`、二进制未扫描 advisory（含 `strings`） | w1 |
| S-01..S-06 | export 闸门与 prepublish-scan 共用同一规则模块（不再两套 grep）；`127.0.0.1:<port>` 全量 + 手机号/邮箱归并 | w1 |

### 明确不做（登记理由）

1. **A4-06 peer 下限四档**：`>=1.0.0` / `>=1.8.0` / `*` / 无 peer 是各包真实用到的宿主 API 下限，不是漂移；
   本轮只把 `*` 两处（file-write-guard/web-search）抬到实测最低可用 `>=1.8.0` 交给 w3，其余不动。
2. **A4-09 `pi-hub` 项目名 26 处**：属契约/边界说明（`PI_HUB_UPLOAD_DIR`、`PI_HUB_BOOT`、`contract.md` 白名单根），
   已登记为「契约性公开项」白名单；删名会破坏 hub 侧可读性（w3 只删部署细节与内部相位号）。
3. **G-14 中文真名**：无形态判据，只做发布前人工 grep（本轮 REPORT 登记）。
4. **A1-19 源码注释里的「审计 §x.y / 第 N 轮」**：只改 README 两处，源码注释留（收益低、touch 面大）。
5. 历史已发布 tarball 里的旧版本不回改（npm 不可变）；本轮只保证 HEAD 起干净。

### gate 增补

- `A:png-ocr`：`docs/*.png` 全部过 tesseract，命中 `/home/`、真实用户名、`ustc-pool|dsf`、wxid、四段私网 IP、手机号即 FAIL；
  阴性控制 = 用 PIL 现场渲染一张含 `/home/<user>` 的 PNG，OCR 必须命中（否则判据失效）。
- `S:scanner-self-test`：`prepublish-scan.mjs --self-test`（w1 交付），每条规则「坏样本必红 + 干净样本必绿」。

## A3 裁定（文档/日志/生成物 lane，回执后追加）

采纳：
- **A3-01 P1**：`scripts/` 会进快照且 `export-public-snapshot.sh` 自持真实字面量 + 自白名单 ⇒ 私有字面量移出 git
  （未跟踪 `scripts/private-patterns.local.mjs`，仓内留 example），快照第 2 步剔除发布辅助脚本，导出后断言 README 无 `/home/|xuqianhui`。
- **A3-02 P1**：LICENSE 三种署名统一（已并入 w3 的 A4-05）。
- **A3-03 P2**：公开文档里作为项目名的裸 `pi-hub` 中性化为「hub 项目/外部消费方」；`PI_HUB_*` 环境变量名与契约行保留；
  扫描器加「裸 pi-hub（非 `PI_` 环境变量名）」规则。
- **A3-04/05 P2**：本机 SSOT 三件（根 `README.md`/`sessions.md`/`registry.tsv`）与 `.pi/memory` 登记为「本机数据，只进私有仓」；
  生成器口径写进 memory；快照门加断言「快照内不得出现 MEMORY.md/registry.tsv/sessions.md」。
- **A3-07 P3**：补 sed `../../pi-plugins/` → `./`；文档口径统一 `~/pi-plugins/<p>`（生成器输出不得直接入文档）。
- **A3-08 P3**：`pi-auto` 的 `audit()` 把 `$HOME` 前缀归约为 `~`（日志在仓外，不打包；降泄漏面）。
- **A3-09 P3**：已并入 w1 的 A2-09（按 `run:` 删 step + 导出后断言）。

不做：`archive/systemd/pi-agents-cron.service` 的代理口/组织域名（`archive/` 已被快照整删，仅私有仓）；
A3 的 141 文件 470 行 H1 命中里，`.pi/plans/**` 与生成物属内部面（本轮只保证公开面干净 + 门禁不写死本机路径）。
