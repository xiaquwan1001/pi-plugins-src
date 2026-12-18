# PLAN — 自研 npm 包「无本机 prompt 自解释」整改（2026-12-12）

> 依据：`../2026-12-12-npm-selfdesc-audit/AUDIT.md`（PASS 1 · WARN 11 · FAIL 1）。
> 口径：`./POLICY.md`（五条判据 + 表格/路径/排障段模板 + 硬边界）。
> 门禁：`./gate.sh <包…>`（A/B/C/D 机检，三态退出码；E 靠人工）。
> 基线（2026-12-12 门禁实测）：**13 包 → PASS 1（pi-reload-queue）/ FAIL 12**，逐包缺口见下表「gate 基线」列。

## 1. lane 表（文件互斥：一个包只归一个 lane）

| lane | 包（文件所有权） | gate 基线缺口 | 门禁命令 | 依赖 |
|---|---|---|---|---|
| **L-web** | `web-search/`（README） | A B C D（唯一 FAIL：无 `pi install`、`/usr/bin/node`、无 env 表/排障段） | `gate.sh web-search` | 无（最优先） |
| **L-handoff** | `pi-agent-handoff/`（README+CHANGELOG）、`pi-mailbox/`（README）、`context-meter/`（README） | handoff：B C D；mailbox：B；context-meter：B | `gate.sh pi-agent-handoff pi-mailbox context-meter` | 无 |
| **L-guard** | `pi-file-write-guard/`（README+package.json description）、`pi-hub-status/`（README） | guard：B C（+E：description 写 warnings 但默认 block）；hub-status：B（+D 弱：Tailscale 表述） | `gate.sh pi-file-write-guard pi-hub-status` | 无 |
| **L-wechat** | `pi-wechat-gateway/`（README+CHANGELOG）、`pi-session-integrity/`（README）、`mcp-stdio-server/`（README）、`pi-plugin-kit/`（README） | wechat：B D（`/home/<you>`、一次性切流史、「硬规则 2」引用）；integrity：B（+版本号 0.5.2→0.5.6、`/proc` 平台声明）；mcp：A C；kit：A B | `gate.sh pi-wechat-gateway pi-session-integrity mcp-stdio-server pi-plugin-kit` | 无 |
| **L-auto** | `pi-auto/`（README+CHANGELOG）、`pi-undo/`（README） | auto：B（3 个 env 未写全）D（CHANGELOG 项目名）；undo：C（缺"无状态文件"说明） | `gate.sh pi-auto pi-undo` | 无（pi-auto README 刚改过，别回退 3.3.0 段） |

`pi-reload-queue` 已 PASS，不在本批；`pi-budget` 无 `package.json`，不在范围。

## 2. 硬约束（沿 POLICY §5）

- 只改 `README.md` / `CHANGELOG.md` / `package.json` 的 `description`；**不改源码、不加功能说明、不改版本号**（`pi-session-integrity` 的 0.5.2→0.5.6 是唯一例外，属纠错）。
- **不 commit**（父会话统一提交）；不碰别人 lane 的包。
- 允许新增 `./allow-undeclared-env.txt` 行，但**必须写理由**，且只登记「跟随宿主、不是本包开关」的变量。
- 文档改动后跑该包测试（有 `test/` 就跑 `node --test test/`，有 `npm test` 就跑它），全绿才算完。
- 本机专有事实一律中性化（项目名/绝对路径/发行版假设），历史数字可留。

## 3. 验收（父会话执行）

1. `bash .pi/plans/2026-12-12-npm-selfdesc/gate.sh all` → **PASS 13 / FAIL 0**（`pi-budget` 无 package.json，`all` 自动跳过它）。
2. 逐包跑一次测试（本轮只动文档，测试读数应与改前一致）。
3. 门禁自证（阴性对照 ≥2，必须实测变红）：
   - NC-1：临时删掉某包 README 的 `pi install` 行 ⇒ 该包 A=FAIL；
   - NC-2：临时把 README 里某个 `~/…` 改成 `/home/someone/…` ⇒ 该包 D=FAIL；
   - NC-3（可选）：把 env 表头「默认」删掉 ⇒ 该包 B=FAIL。
   三条各自记「命令 + 读数」，还原后必须回到 13/0。
4. `shipcheck ~/pi-plugins` 全绿 + `docs-health --brief` 0 FAIL。
5. 提交：每 lane 一个 commit（`docs(<包>): …`），中文标题。

## 4. 交付物

- `REPORT-<lane>.md`（每 lane）：改动文件、gate 前后、E 人工结论、残余。
- `CLOSEOUT.md`（父会话）：13 包前后读数表、NC 三条、测试读数、commit 列表。

## 5. 父会话复核项（lane 回来后做）

1. **随包发布的其它材料也要口径一致**（gate 只对 README 做 A/B/C，但 `files` 里的
   `docs/*.md`、`skills/*/SKILL.md`、`README.zh-CN.md` 同样是读者可见面，且 D 判据已扫到它们）：
   逐包 `rg -n '默认|default' <包>/docs <包>/skills <包>/README*.md` 与 `src` 的实际默认值对一遍，
   发现矛盾就归到对应 lane 的 report 里补（例：`pi-file-write-guard/README.zh-CN.md` 的 `bash_mutation` 默认值
   与 0.4.0 起的 block 矛盾，已在 L-guard 里修）。
2. **写死计数/版本号**：随包文档里“N 个用例”“vX.Y.Z”这类手抄数字，要么改成实测命令口径，
   要么保持与实际一致（`pi-session-integrity` 的 0.5.2→0.5.6 属此类）。
