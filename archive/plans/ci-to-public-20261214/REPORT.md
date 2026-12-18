# REPORT — 私有 Actions 额度到顶后的「重活搬去公开镜像」（2026-12-14）

## 0. 一句话
私有池（Pro 3000 min/月共享池）已经**用尽且开始拒跑**，pi-plugins 占 93%；公开仓 Actions **100% 免费**。
本批把日常验证面搬到公开镜像（`.githooks/pre-push` → `scripts/push-public-snapshot.sh`），私有仓 push 只留
内部计划门。端到端实测：同一个提交，公开仓 **17/17 job 全绿**（免费），私有仓 2 job 因额度被拒。

## 1. 实测读数（可复算）
`gh api "/users/xiaquwan1001/settings/billing/usage?year=2026&month=12"`（只取 `unitType=Minutes`）：

| 池 | 12 月已用 | 计费 |
|---|---|---|
| **私有**：pi-plugins 2805.2 / limbus-auto 123 / mpv-repro 35 / pi-plugins-public 21 | **2984.2 min**（额度 3000） | 到顶 |
| 公开：netease-mini-player 2323 / PiliPlusPlus 1688 / pi-hub 880 / pi-hub-android 522 / Median 258 / **pi-plugins-src 256** … | **6263 min** | `discountAmount == grossAmount`，**net $0** |

- 私有仓 180 次 run ⇒ **15.6 min/run**（17 job × 进一取整 1 min），13 次/天 ⇒ ~200 min/天。
- **拒跑证据**（不是"快用完"）：run 49214852616 / 49214960697 的 annotation 原文
  `The job was not started because recent account payments have failed or your spending limit needs to be increased`（0 step、0 runner）。
- 同一时刻公开镜像 `pi-plugins-src` 的 run 仍 **17/17 绿** ⇒ 公开免费这条已由数据证明。

## 2. 本批落地
| 文件 | 内容 |
|---|---|
| `scripts/push-public-snapshot.sh`（新） | 导出 HEAD（复用 `export-public-snapshot.sh` 的出口闸门：prepublish-scan / LICENSE / README）→ clone 公开仓 → 整体替换工作树 → **判树幂等** → fast-forward 提交 `snapshot: <sha>` → push |
| `.githooks/pre-push`（新）+ `git config core.hooksPath .githooks` | 推 `main` 到 `origin` 前同步快照；**失败即拦下推送**（`PI_SNAPSHOT_SKIP=1` 逃生）。其它远端/标签/功能分支放行 |
| `.github/workflows/ci.yml` | `packages` matrix 改 **workflow_dispatch only**（push 17 job → 2 job）；加 `workflow_dispatch` 入口；文件头写清分工与「别改回去」的理由 |
| `scripts/export-public-snapshot.sh` | 公开面剔除 `.githooks` 与发布脚本；新增 **4b 段**：公开快照里的 `packages.if` 被改回 `any == 'true'`（公开侧必须跑全量） |
| `scripts/README.md` | 索引补一行 |

## 3. 判据 / 阴性控制（都实跑过，不是推断）
1. **公开仓 push 会起 run**：临时分支 `ci-probe-freepath`（带一个文件改动）⇒ run 49220317418 **17/17 success**；跑完已删分支。
2. **force-push 的 root commit 不会起 run**（关键坑，实测两次）：
   - `0f1ea68`（生产脚本第一版：单 root commit force-push main）⇒ **0 条 run**；
   - `b4298d1`（root commit force-push 到非默认分支 `ci`）⇒ **0 条 run**；
   - `e4c8b03`（parent 固定指向旧 base 的 force-push）⇒ **0 条 run**；
   - 同一分支的**普通 fast-forward 提交** `snapshot: a0b0ce9` ⇒ run 49223004647 **success**。
   ⇒ 快照必须是「接在远端 main 之上的 fast-forward 提交链」，脚本注释已写死原因。
3. **导出脚本的 4b 段**：`bash scripts/export-public-snapshot.sh /tmp/snapchk` 后
   `grep "if: \${{" /tmp/snapchk/.github/workflows/ci.yml` ⇒ `needs.changed.outputs.any == 'true'`（私有形态的
   `&& github.event_name == 'workflow_dispatch'` 已消失，YAML 可解析）。反向：私有仓那份 grep 仍带 dispatch 条件。
4. **hook 失败即拦**：一次网络断流（`Connection to ssh.github.com closed by remote host`）时 hook 打印
   「本次推送被拦下」并 exit 1，`git log` 与远端都停在旧 sha —— 失败形态是"推不上去"，不是"静默无 CI"。
5. **私有仓本次 push 的实际成本**：run 49223008075 = 3 job（契约 gate / 变更面 / matrix.pkg skipped），
   job 被额度拒绝 ⇒ 0 min 计费。

## 4. 收口状态
- `bash tools/verify.sh` = **pass=11 skip=0 fail=0**。
- `.pi/plans/gh-actions-minute-cuts-20261213/gate.sh --fast` = pass=10 fail=0（A3/A4/A5 仍绿：`if` 里
  保留了 `needs.changed.outputs.any == 'true'` 子串，判据没被绕过）。
- `.pi/plans/monorepo-20261206/gate.sh --fast`：只差 `D:clean`（当时未提交），提交后已干净；
  存量红 `B:registry` 已在上一批修过。
- `.pi/plans/plugin-audit-round7-20261209/gate.sh --lane all --fast` = pass=69 fail=1，唯一红是
  `A:w6 docs-health`——`.pi/agent/AGENTS.md` 10 KB > 10 KB 上限（**存量**，本批未碰该文件）。

## 5. 留给人工（本批不做）
1. ~~`xiaquwan1001/pi-plugins-public`~~ —— **已删（2026-12-14，用户执行）**，`gh api /repos/xiaquwan1001/pi-plugins-public` 现 404。
2. **spending limit：已裁定 —— 不留兜底额度（2026-12-14，用户原话「我们不留兜底额度」）**。
   做法：保持 $0 硬墙不变。因此下面三条是**设计行为**、不是故障：
   - 私有池到顶后私有仓 job **直接不被启动**（0 step / 0 runner，annotation 就是那句 payments / spending limit）；
   - 公开镜像不可达时不许让无 CI 的提交落地 ⇒ pre-push 钩子 fail-closed 拦下推送；
   - 确实要先推就 `PI_SNAPSHOT_SKIP=1 git push origin main`（stderr 会打印醒目提示，公开面停在上一版）。
   ⚠ 后续会话**不要**再把「临时提一下 spending limit」当成修 CI 的手段 —— 那会直接产生真钱支出（Linux $0.006/min）。
3. ~~limbus-auto 触发面~~ —— **已做**（提交 `f405fb1`，见 §9）；mpv-repro 只看 `workflow_dispatch`，无需改。

## 6. 下次怎么做（操作面）
- 正常干活：`git push origin main` 即可 —— hook 自动同步快照，公开仓跑全量；私有仓只跑内部计划门。
- 想在私有检出上跑一次全量：`gh workflow run ci.yml -R xiaquwan1001/pi-plugins --ref main`（会花 ~17 min 额度）。
- 只想验快照干不干净：`bash scripts/push-public-snapshot.sh --dry-run`。
- 公开仓因为网络/凭据推不上去但确实要推：`PI_SNAPSHOT_SKIP=1 git push origin main`（会在 stderr 打印醒目提示）。

## 7. 2026-12-14 追加：私有仓 push 从 2 job 再压到 1 job

`changed` job 也移进 `workflow_dispatch`（push 时它算出来的矩阵没人用）：
- 私有 ci.yml：`changed` 加 `if: ${{ github.event_name == 'workflow_dispatch' }}`；
- `export-public-snapshot.sh` 的 **4b** 段扩成「拆掉两处 if + 收口断言」（公开面不许残留任何 `event_name == 'workflow_dispatch'` 的 `if`，残留即 exit 1）。
- 实测：私有 push run 49228569817 = `跨仓契约 gate`（被额度拒）+ `变更面 skipped` + `matrix.pkg skipped` ⇒ **真正计费的 job 从 2 降到 1**；
  同一提交公开镜像 run 49227985735 = **17/17 success**（`changed` 在公开面无条件运行，矩阵照旧全量）。

## 8. 2026-12-14 追加：可复算的读数工具

`bash .pi/bin/ci-minutes.sh [年 月] [--json]` —— 直接读账单并按**真实 visibility**拆成私有/公开两栏
（原 JSON 里没有可见性，按仓库名猜会把 netease-mini-player / pi-hub / Median 这些**公开**仓算进私有）。
当前读数：私有 **2983.2 / 3000（99.4%）**、公开 **6358 min（$0）**、`netAmount` 合计 **$0.00**。
可见性缓存 `~/.cache/pi-ci-minutes/`（同一个仓一天只查一次）；查不到的仓归到「未知」栏（已删/改名仓，如
`pi-plugins-public` 的 21 min 历史用量、`paseo` 改名前的 56 min）。

## 9. limbus-auto（另一个私有仓）：只挡两端，不动判据

`~/limbus-auto/.github/workflows/gate.yml`（提交 `f405fb1`）：
`tags-ignore: ['**']` + `paths-ignore: ['.pi/reports/**', '.pi/boot/**', '.pi/tmp/**']`。
**故意没有**整目录忽略 `.pi/**`：`tools/gate.py` 的 A11「真帧语料完备」读 `.pi/evidence/`，
整目录忽略会让「只改证据」的 push 跳过唯一验它的那条判据。
`mpv-repro`（35 min）本来就只看 `workflow_dispatch`，无需改；它那 35 min 是过去手点的历史量。

## 10. 存量红（三条全部清零：前两条由同批派出的 peer 会话清掉，第 3 条本批修）
1. ~~`.pi/plans/plugin-audit-round7-20261209/gate.sh` 的 `A:w6 docs-health`：`~/.pi/agent/AGENTS.md` 10 KB 超限~~
   ⇒ **已修**（home 层 peer `88091907`）：AGENTS.md **10489 → 9594 字节**，机制搬进
   `rules/{memory,subagents,ci-infra}.md`、37 条编号与顺序一条不删；实测 `docs-health: 0 FAIL / 1 WARN`、
   round7 门 `pass=70 fail=0`（之前 `pass=69 fail=1`）。
2. ~~`~/limbus-auto` 的 `tools/gate.py --arch-only` = 25 项里 3 FAIL（文档生成块漂移）~~
   ⇒ **已修**（limbus-auto peer `8199fa31`，提交 `bc3295e`）：重生成三处生成块；
   实测 `GATE OK：25 项（FAIL 0 / WARN 0）`。
3. ~~**`pi-auto` 的 `test/boot-done-broadcast.test.mjs:70` 是 flaky**~~ ⇒ **已修**（本批，提交 `b52552f`）：
   现象是公开镜像 run 49230915315 attempt 1 红 `Error: ENOENT … /tmp/pi-auto-XXXX/gw-text.txt`，rerun 即绿。
   根因不是「CI 慢」而是**假网关 CLI 的写盘顺序**：它先 `>> FAKE_GW_LOG` 再 `> FAKE_GW_TEXT`，而用例是拿
   「调用日志里出现 1 条」当「子进程已跑完」的判据 ⇒ 两个 write 之间的窗口里读正文就 ENOENT。
   修法：调换顺序（正文先写），断言前再加一道 `waitFor(正文存在)`；**并加一条结构不变量用例**
   锁住顺序（把两行 printf 换回去 ⇒ 用例必红，已用临时副本实测阴性控制）。
   `registry` 用例基线 172→173、`build.py --write` 回填 README/sessions；
   随后的公开镜像 run（`b52552f`）**attempt 1 即 3/3 绿**（变更面只切到 pi-auto + always-on 两个 job）。

## 11. 2026-12-14 追加：让「额度回退」变红 + 可判的预算口

`.pi/plans/gh-actions-minute-cuts-20261213/gate.sh` 从 10 条腿加到 **15 条**（`--fast` 13 条）：

| 腿 | 判什么 |
|---|---|
| `A8 私有 push 只跑 1 个计费 job` | 私有 ci.yml：有 `workflow_dispatch` 入口；`changed` 与 `packages` 的 `if` **都**带 `event_name == 'workflow_dispatch'`；`packages.if` 保留 `needs.changed.outputs.any` |
| `A8b export 4b 段` | 导出脚本里那段「拆两道 if + 收口断言」还在（静态：三个关键串） |
| `A9 阴性控制` | 把 `changed` 的 dispatch 条件摘掉 ⇒ A8 **必红**（实测 `GOOD：摘掉后 A8 会红`） |
| `S2 真导出（非 --fast）` | 真跑一次 `export-public-snapshot.sh`，断言公开快照的 ci.yml **没有任何** dispatch 条件、`changed` 无 if、`packages` 仍判 any |

为什么它必要：把 `packages.if` 改回 push 触发**不会让任何其它门变红**，只会让额度再烧光一次
（12 月 2805 min 就是这个形状），所以只能专门写一条腿盯它。

预算口：`bash .pi/bin/ci-minutes.sh --check 80` —— 私有额度占用 ≥ 80% 就 exit 1（可挂 cron/timer）。
双向实测：`--check 30` ⇒ rc=1（`CHECK FAIL：私有 2983.2 min ≥ 900`）；`--check 120` ⇒ rc=0（`CHECK OK`）。

**下一步预测**：下次额度重置后，本仓每次 push ≈ **1 min**（contract 一个 job）、13 次/天 ⇒ 约 390 min/月；
limbus-auto 挡掉 tag 与台账类变动后再降一点，mpv-repro 只看手点。合计远低于 3000。
