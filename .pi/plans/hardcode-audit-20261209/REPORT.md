# REPORT — 第 8 轮：硬编码 / 本机数据 查漏补缺（2026-12-09）

依据：`PLAN.md`（wave A 4 条只读 lane + L0 两轮裁定 + wave B 6 条 worker lane + 1 条相邻调查 lane）。
用户授权范围：审计 + 修复；发版/推送/快照按本仓既有发布流程（发布面门 + 契约门 + 双推送）。

## 0. 一页数字

| 项 | 读数 | 命令 |
|---|---|---|
| 审计回执 | A1 19（P1×3/P2×7/P3×9）· A2 14（P1×5/P2×6/P3×3）· A3 9（P1×2/P2×4/P3×3）· A4 13 缺口 + 13 finding | `lanes/A{1,2,3,4}/FINDINGS.md` |
| 本批门（L0 持有） | **pass=9 fail=0 skip=3**（skip 全部是「工作树脏 ⇒ 快照基于 HEAD 不反映本轮」的诚实 SKIP；提交后补跑） | `bash .pi/plans/hardcode-audit-20261209/gate.sh --lane all` |
| 扫描器规则 / 阴性控制 | **32 条规则（+1 本机私有叠加层）· self-test cases=47 fail=0** | `node scripts/prepublish-scan.mjs --self-test` |
| 发布面扫描 | 12 包 tarball **block=0 advisory=60**（agent-dir 53 + external-project 7）· 工作树快照面 **files=237 block=0** | 同上 / `--scan-dir` |
| 契约门 / 发布面门 / monorepo 门 | 27/0 · 12/0（`--tests`）· 25/1（唯一红 = 工作树未提交） | `contract-check.mjs`、`check-release-face.sh --tests`、`monorepo/gate.sh --fast` |
| 第 7 轮门 | 71/1→见 §5 | `plugin-audit-round7/gate.sh --lane all --fast` |
| 包测试 | handoff **91** · context **15** · write-guard **72** · si **43** · mailbox **见 §5** · auto **112** · undo **14** · web-search **49** · wechat **88** · reload **18** · kit **23** · mcp **19** | 逐包 `npm test -w` |
| typecheck / 生成物 / docs | tsc rc=0 · `build.py --check` 无漂移 · docs-health 0 FAIL | — |
| demo 截图 | 6/6 重渲染，OCR 本机数据命中 **0/6**（旧图 5/6） | `lanes/w4/LANE.md`、`.pi/bin/demo-shots.sh` |

## 1. 修掉的 P1

| 来源 | 问题 | 落点 |
|---|---|---|
| A1-01/02/03 | 3 张 `docs/demo.png` 是真终端截图，图内直接含 `/home/xuqianhui/...`；文本 grep 与 tarball 面都看不到，快照闸门放行 | 6 张统一用 `.pi/bin/demo-shots.sh`（`env -i` + 假 HOME + 假 provider + 本地假模型）重渲染；门新增 `A:png-ocr`（tesseract + PIL 阴性控制） |
| A2-02 | `A:w6 docs-health` 在工具缺失时 `exit 0` 被 `chk` 记成 **PASS**（id 里却写着「诚实 SKIP」） | 拆成三态：缺工具 ⇒ `skip` |
| A2-01/A2-03 | 本批门 `A:no-home-literal`/`A:no-lan-ip` 在目标缺失时静默 PASS；`S:scanner-self-test` 把任何失败都映射成 SKIP | 扫描面非空才算 PASS（<50 文件判 FAIL）；`S` 段三态（rc=2 能力缺失 ⇒ FAIL） |
| A2-07/A2-10 | 三处门把 `/home/xuqianhui/...` 写成唯一默认；`bin/pi-plugins` 的 `ROOT=~/pi-plugins` 写死（仓库在别处即 `FileNotFoundError`，并传染 CI 的 monorepo 门） | 全部改自推路径 / `PI_HUB_DIR` + 缺失即 SKIP；`bin/pi-plugins` 由 `__file__` 推导，slug 按宿主规则生成 |
| A3-01 | `scripts/export-public-snapshot.sh` 自身含真实用户名/私活项目名/代理口，且被闸门整文件白名单放行 ⇒ 随公开快照外发 | 模式串移入规则模块（真实字面量只在**未跟踪**的 `scripts/private-patterns.local.mjs`）；快照第 2 步剔除发布辅助脚本；导出后整树过扫描器 |
| A4-05/A3-02 | 12 份 LICENSE 三种署名（含 `xuqianhui` = 登录名、`Qinghuan Xia`）且被 `*/LICENSE:*` 整文件白名单掩盖 | 12 份统一 `Copyright (c) 2026 Qianhui Xu`；白名单收窄为「该行形态」；`local-identity` 规则判 block |
| A4-01/G-01/02 | `~/.pi/agent/<任意子路径>` 只记 advisory ⇒ 内部计划/会话历史进 tarball 也不红（门是 block=0 口径） | agentDir 改**白名单**（产品目录），白名单外升 block |
| G-05/06/07/08 | wxid、私网 IP、主机名、真实 UUID 四类**一条规则都没有** | 全部补上并各带坏样本自测（LAN IP 必须四段：三段宽松版在 `package-lock.json` 误报 81 次） |

## 2. 其余落地

- **pi-mailbox**：附件白名单改**双根**（`<agentDir>/uploads` 新默认 + `~/.cache/pi-hub/uploads` 兼容读，hub 侧已确认
  「默认安装形态就是未设 env」）；`PI_HUB_BOOT` 进 boot 判据；报告 `duplicate-id`（见 §5）与 `dedupeKey` 跨批去重。
- **pi-agent-handoff**：`isBootSession` 加 `PI_HUB_BOOT`（hub 唯一生产者）；**stale-ctx bug 修复** —— `/handoff-new`
  换手后 `log()` 再读 `ctx.cwd` 导致每次交接都在 TUI 显示 `This extension ctx is stale...`（w4 渲染截图时发现），
  改成入口快照 `cwd/sessionId/ui`，审计字段与事件集不变。
- **pi-wechat-gateway**：`hubSlug` 默认 `hub` → `inbox`（去掉产品语义里的外部项目名）；两条真 `getUpdates` 游标/真
  bot accountId 换同结构假值；legacy 凭据目录进规则白名单并写明「公开上游插件的既定目录」。
- **pi-auto**：`audit()` 把 `$HOME` 前缀归约为 `~`；README/注释去「本机 947→940」「litellm 本机网关」等实测数；
  boot 简报文档不再写死外部项目的 systemd 单元名。
- **web-search / context-meter / mcp-stdio-server / pi-file-write-guard / pi-session-integrity / pi-reload-queue**：
  `files` 补 `docs`+`LICENSE`、补 `author`、peer `*` → `>=1.8.0`、删只跑过一次的 `.gitlab-ci.yml`、
  README 去私有 pool 名（`dsf/dsf2/glm/ustc-pool`）与本机会话规模数字、本机安装布局路径。
- **工具链单一真源**：新增 `scripts/private-patterns.mjs`（规则表 + 通用化替换表 + 自测样本，`--scan-dir`/`--self-test`/
  `--generalize-dir`），`prepublish-scan.mjs` 与 `export-public-snapshot.sh` 共用；快照导出改按 `run:` 内容删内部 step，
  导出后断言无 `.pi/plans`、无 `registry.tsv`/`sessions.md`/`MEMORY.md`、无家目录字面量。
- **门禁可移植**：`gate-lib` 增 `hasgrep_code`（排除纯注释命中）与 `TMPDIR`+`$$` 日志名；8 个取证脚本改相对 import；
  两条过期判据更新到现符号；`B:registry`、hub lane、三条历史门的本机默认值都改成三态 SKIP。

## 3. 明确不做（登记理由）

1. `peerDependencies` 四档下限（`>=1.0.0`/`>=1.8.0`/`*`/无）按各包真实用到的宿主 API 保留，只把两个 `*` 抬到 `>=1.8.0`。
2. 公开文档里作为**契约**的 `pi-hub` / `PI_HUB_*`（`PI_HUB_UPLOAD_DIR`、`PI_HUB_BOOT`、`contract.md` 白名单根）保留；
   只删部署细节与内部相位号。扫描器把裸 `pi-hub` 记 advisory（`external-project`），路径形态由 `x-suite` 拦。
3. 中文真名无形态判据（只能发布前人工 grep），本轮只在 REPORT 登记。
4. 源码注释里的「审计 §x.y / 第 N 轮决策」只清 README 面（收益低、touch 面大）。
5. 已发布旧版本 tarball 不回改（npm 不可变）；本轮只保证 HEAD 起干净。

## 4. 门与自证

- 新增判据：`A:png-ocr`（含 PIL 阴性控制：现场渲染含 `/home/<user>` 的 PNG，OCR 必须读出；实测 DejaVuMono 22px 下
  tesseract 把 `q` 读成 `g`，故判据取「home + ianhui」）、`A:scan-worktree`、`A:scripts-no-private`、
  `A:snapshot-no-ssot`、`A:snapshot-clean-tree`、`S:scanner-self-test`。
- 假绿防线：扫描面 <50 文件判 FAIL；工具缺失只能 SKIP；`--self-test` 的 rc=2（能力缺失）判 FAIL；
  工作树脏时快照判 SKIP 而不是拿 HEAD 冒充。
- 阴性控制（各 lane 记录）：扫描器 47 例 · 双根白名单 · `PI_HUB_BOOT` · handoff stale-ctx · mailbox `duplicate-id` ·
  demo 旧图 5/6 命中。

## 5. 相邻任务：mailbox 重复投递（用户报「有概率发两遍」）

调查 lane：`.pi/plans/mailbox-duplicate-20261209/lanes/inv/REPORT.md`（2096 个会话文件 + 289 条投递日志 + 6 个复现）。
结论：**读方并发不是主因**（双 drainer 200 条实测 0 重复；认领是原子 rename）。主因两条：
① 契约没有幂等键，`dedupeKey` 只对 `from:"pi-auto"` 且只在**单批**内生效 ⇒ 写方重试/双写各投一次（真数据：16s 双投）；
② 两个投递者投同一段文本（真数据：会话里 3 条、`delivered.log` 只有 2 条）。caveat：认领后崩溃/卡死 >10 min 会被
`gc` 只按 mtime 无条件放回 ⇒ 重投（真数据 0 次）。修法（w6）：日志加 `file/claimedPid/sha12`、teardown 透传 reason、
契约加**可选 `id`** + 读方持久化「已投 id」台账（24h/1000 条）、`dedupeKey` 跨批 10 分钟、`.delivering` 带认领 pid 且
gc 只在认领者已死时放回。

## 6. 发布与推送

（收口后填：commit / npm / tag / 双推送 / 公开快照 / 干净装核对）

## 7. 残留

（收口后填）
