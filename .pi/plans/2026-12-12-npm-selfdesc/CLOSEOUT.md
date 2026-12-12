# CLOSEOUT — 自研 npm 包「无本机 prompt 自解释」整改（2026-12-12）

依据：`../2026-12-12-npm-selfdesc-audit/AUDIT.md`（原始审计：PASS 1 · WARN 11 · FAIL 1）。
口径：`POLICY.md`。门禁：`gate.sh`（A 安装方式 / B env 表+变量覆盖 / C 排障段+路径模板 / D 跨机型专有事实；E 人工）。

## 1. 门禁前后（父会话逐条独立重跑，不采信 lane 自报）

| 包 | 改前 | 改后 |
|---|---|---|
| context-meter | A=PASS B=FAIL C=PASS D=PASS | **PASS** |
| mcp-stdio-server | A=FAIL B=PASS C=FAIL D=PASS | **PASS** |
| pi-agent-handoff | A=PASS B=FAIL C=FAIL D=FAIL | **PASS** |
| pi-auto | A=PASS B=FAIL C=PASS D=FAIL | **PASS** |
| pi-file-write-guard | A=PASS B=FAIL C=FAIL D=PASS | **PASS** |
| pi-hub-status | A=PASS B=FAIL C=PASS D=PASS | **PASS** |
| pi-mailbox | A=PASS B=FAIL C=PASS D=PASS | **PASS** |
| pi-plugin-kit | A=FAIL B=FAIL C=PASS D=PASS | **PASS** |
| pi-reload-queue | PASS | PASS（未动） |
| pi-session-integrity | A=PASS B=FAIL C=PASS D=PASS | **PASS** |
| pi-undo | A=PASS B=PASS C=FAIL D=PASS | **PASS** |
| pi-wechat-gateway | A=PASS B=FAIL C=PASS D=FAIL | **PASS** |
| web-search | A=FAIL B=FAIL C=FAIL D=FAIL | **PASS** |

`gate.sh all`：**改前 PASS=1 FAIL=12 → 改后 PASS=13 FAIL=0 SKIP=0**（`pi-budget` 无 `package.json`，自动不计）。

## 2. 门禁自证（阴性对照，全部实测变红后还原回 13/0）

| NC | 注入 | 结果 |
|---|---|---|
| NC-1 | 删掉 `context-meter/README.md` 的 `pi install npm:pi-context-readout` 行 | `FAIL context-meter：A=FAIL` |
| NC-2 | README 里一处 `~/` 换成 `/home/someone/` | `FAIL context-meter：D=FAIL`（命中行原样打印） |
| NC-3 | 只把 env 表表头第二列「默认」改成「缺省值」 | `FAIL context-meter：B=FAIL` |

**NC-3 抓到一次真实假绿**：首版判据用 `^\|.*默认`，会被正文表格里任意含「默认」的单元格满足
（`context-meter` 的合作表就有 `35% 默认` 一行）⇒ 已改成「第二列**恰好**是 `默认`/`默认值`/`Default`」的
awk 判据，重做 NC-3 才变红。同类修正：`\bPI_…\b` 词边界（原来 `CORE_API_VERSION_EXPECTED`
会被当成 `PI_VERSION_EXPECTED`）。

## 3. 测试读数（`npm test`，逐包）

context-meter 15 · mcp-stdio-server 19 · pi-agent-handoff **117 pass / 0 fail / 6 skip** ·
pi-auto 148 · pi-file-write-guard 78 · pi-hub-status 15 · pi-mailbox 124 · pi-plugin-kit 41 ·
pi-session-integrity 44 · pi-undo 14 · pi-wechat-gateway 87 · web-search 49 —— 全绿。

两处读数说明：

1. `node --test test/`（目录形式）在 Node v24.22.0 上对部分包报 `MODULE_NOT_FOUND`/`Cannot find module '<pkg>/test'`，
   **不是**测试失败；有效读数一律用包内 `npm test`（`'test/*.test.mjs'` glob）。
2. `pi-agent-handoff` 改前就是 119 pass / **3 fail**（我 `git stash` 掉本 lane 改动复跑，读数完全相同 ⇒ **改前就红**）。
   根因是 `~/.pi/agent/npm/node_modules/pi-subagents` 缺 `@earendil-works/pi-tui`——那是换装 git 源后遗留的
   陈旧 npm 副本。处置：`npm uninstall pi-subagents`（`~/.pi/agent/npm`，保留 `@pi-archimedes/sudo`），
   改为 117 pass / 0 fail / 6 skip（skip 是「需要该安装才跑」的那几条，诚实 SKIP）。

## 4. 提交

12 个 `docs(<包>): …` 提交（每个 lane 一组，见 `git log --oneline -12`），另有一个 `docs(plans): …`
提交本目录（PLAN/POLICY/gate/allowlist/5 份 REPORT/AUDIT/CLOSEOUT）。E 类人工结论：

- `pi-file-write-guard`：description 原写 “warnings”，实际默认 `mode: "block"`（`src/config.ts:56`）——
  已改「block by default，`codes` 可降级 warn/off」，并同步修正 `README.zh-CN.md` 里 `bash_mutation`
  的陈旧默认值（旧文档写 `warn`，0.4.0 起是 `block`）。
- `pi-session-integrity`：README 版本号 0.5.2 → `package.json` 的 0.5.6。
- 其余 11 包 description / README 首段 / 工具 prompt 提示口径一致。

## 5. 残余（未在本批做，都记在这）

1. ~~`web-search/src/index.ts:77` 的 `web_search` promptSnippet 漏 `browser` provider~~ —— **第二批 C1 已修**（现为 `…/AnySearch/Firefox`，见 §6）。
2. `pi-auto/README.md` 曾有一处裸相对路径 `state/auto/audit.log`（lane 标明范围外）已由父会话改成
   `<agentDir>/state/auto/audit.log`。
3. 本门禁只看 `README.md` 的 A/B/C；随包发布的 `docs/*.md`、`skills/*/SKILL.md` 只受 D 覆盖。
   若要把 A/B/C 也扩到这些文件，另立批次（现在 13 包的 D 已 0 命中）。
4. `pi-budget` 无 `package.json`，不在 npm 包范围（`gate.sh all` 自动跳过）。

## 6. 第二批（`../2026-12-12-closeout2/`）：收尾，已全部落地

| lane | 结果 | 读数 |
|---|---|---|
| C1 提示一致性 | `web-search/index.ts` 的 snippet 与文件头注释补 `Firefox`；另有 2 处「提示 vs README」文本矛盾 | `gate.sh all` = 13/0；web-search 49、context-meter 15、pi-auto 148，全 0 fail |
| C1 补（父会话） | 扫出**提示面还在引本机规则编号**：`pi-auto/switch.ts` 的「规则 23」、`pi-agent-handoff/brief-compose.ts` 的「规则 18」 | pi-auto 148/0、pi-agent-handoff 117/0/6skip |
| C2 gate v2 清单 | `GATE-V2-GAPS.md`：随包非主 README 的 `.md` **只有 8 个**（前提比任务里说的窄），差距 **23 条 / 7 包**（A6 B7 C6 E4） | 只读，未改包内文件 |
| C3 docs-health | `~/litellm/README.md:381` 的已删 venv 改成「与本 README 同级的 `next-venv` 目录，冒烟后已删」；**不建豁免**（工具把豁免定义为跨机路径） | `docs-health --brief` = **0 FAIL / 0 WARN / 0 NOTE** |
| C4 分支/工作树归档 | 5 个分支逐条取证后建 `archive/*` tag **只推 fork**、删本地分支；清 3 个 worktree + `/tmp/psub-main-check`；主检出 FF | `git branch` 只剩 `main`；`tag -l 'archive/*'` = 5（`ls-remote fork` 一致、origin 无）；`fsck` exit=0，11 个 dangling 均为历史 WIP（归档 tip 不在其中） |

**C4 的一处前提更正（我原 brief 错了）**：`~/work/pi-subagents` 是**主工作区**（`.git` 在里面），`pi-subagents-7db673d4`
只是它的 link worktree——`git worktree remove` 对主工作区必然拒绝，强删等于毁库。处置：先取证
（`status --short` 干净 + `merge-base --is-ancestor` 成立）再 `checkout -B main origin/main`（本地 main 原落后 43 提交、
无独有提交 ⇒ fast-forward），然后删最后一个被它占用的分支。

复核（父会话独立跑）：`C2` 的 Top 两条抽查成立——① `wechat` SKILL 写「要立刻发用 `now`」，而
`src/router.ts:108` 只对 `urgent` 放行免打扰（`now` 仍排队）= 真误导；② `pi-auto/docs/schedules.md:11,16`
写 `~/.pi/agent/bin/mailbox-send`（本机软链）而非随包的 `mailbox-send`。

## 7. 下一批的输入（不属本次，已登记）

`../2026-12-12-closeout2/GATE-V2-GAPS.md` §3 给了 6 条「值得先修」；建议拆两 lane：
`pi-wechat-gateway` 的 `skills/**/SKILL.md` + README 一组、`pi-auto` 的 `docs/schedules.md` + `docs/error-nudge-scope.md` 一组；
修完用同一份清单当验收（本门禁 `gate.sh` 不覆盖这些文件，扩 A/B/C 到它们需要先把「随包 .md 清单」变成机检）。
