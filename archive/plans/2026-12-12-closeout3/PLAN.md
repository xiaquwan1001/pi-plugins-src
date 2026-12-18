# PLAN 3 — gate v2 清单落地（2026-12-12）

输入：`../2026-12-12-closeout2/GATE-V2-GAPS.md`（23 条 / 7 包，A6 B7 C6 E4；§3 给了 6 条「值得先修」）。
目标：把「随包发布的 `.md`（除主 README）」也纳入可机检的自解释判据，并修掉会让人**照做就静默失效**的那几条。

## lane 表（文件互斥）

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **D1 wechat** | `pi-wechat-gateway/skills/wechat-gateway/SKILL.md`、`pi-wechat-gateway/README.md` | ① **B1**：SKILL:15「要立刻发用 `now`」是错的——`src/router.ts:107-110` 只有 `urgent` 绕免打扰（`now` 仍排队且不报错）；改成正确口径并点明默认 `digest`。② **A1+A2**：SKILL 补「前置」段（服务本体需 `npm i -g` + `install` 起 systemd；装成 pi 包只是把说明交给模型）+ 删掉/改写悬空的「见 `mcp.json`」。③ **E1**：入站标签 SKILL `【pi:wechat:in】` vs README `【微信】`——**改 README**（`src/router.ts` 与现代行为站 SKILL），把 `README.md:144-152` 现在是现在时那段对齐。 | `gate.sh pi-wechat-gateway` 仍 PASS；`npm test`（改前 87 pass / 1 skip）不变；每条给出「原文 → 新文」对照 |
| **D2 pi-auto + handoff** | `pi-auto/docs/schedules.md`、`pi-auto/docs/error-nudge-scope.md`、`pi-agent-handoff/skills/agent-handoff/SKILL.md` | ① **C4**：`schedules.md:11/16/33` 的 `~/.pi/agent/bin/mailbox-send` → `mailbox-send`（并在开头声明前置：`pi install npm:pi-mailbox` 且 `mailbox-send` 在 PATH）。② **B3**：`error-nudge-scope.md:26` 说「同文件两个字段」——`nudgeAttempts` 是内存态、`reload` 归 0，只有 `idleNudges` 落盘；更正表格该行 + 补一句注（以 `src/units/session/runtime.ts` 与 `state` 写盘为准，先读代码）。③ **A4**：handoff SKILL:43 的例子用了不存在的 `grow_loop`，换成现有工具（`auto_timer`/`auto_bg`/`session_handoff`），并保住「换会话后旧 timer 全死」这条提醒。 | `gate.sh pi-auto pi-agent-handoff` 仍 PASS；`npm test`：pi-auto 148、handoff 117/0/6skip 不变 |
| **D3 机检化** | 只写 `.pi/plans/2026-12-12-closeout3/`（新脚本 + 清单） | 把「随包发布的非主 README 的 `.md`」变成**生成式清单**（从各包 `package.json.files` ∩ 磁盘推导，不手抄），并写 `gate-docs.sh` 把 POLICY 的 A/B/C 套到这些文件上（清单为空就 SKIP，三态退出码）。用它复跑，给出「23 条还剩几条、哪几条是它抓不到的」 | `gate-docs.sh` 在现有状态上要能变红（列出真实缺口）；`--list` 输出 8 个文件与 C2 清单一致；对**空清单**要 SKIP 不得 PASS |

## 硬约束

- 只改文档；D1/D2 不许改源码（数字/默认值一律先读代码再写，不许抄 C2 清单）。
- 不 commit（父会话统一）；不碰别人 lane 的文件。
- D3 只新增文件，不改 `../2026-12-12-npm-selfdesc/gate.sh`（那个保持 README 口径）。
- 每条改动在报告里给「文件:行 原文 → 新文」两行对照，便于父会话核对（不看 diff 也能判）。

## 父会话验收

1. `gate.sh all` = 13/0；`gate-docs.sh` 读数（缺口数下降或已 SKIP 且说清理由）。
2. 12 包 `npm test` 与第二批读数一致。
3. `docs-health --brief` 仍 0/0。
4. 提交：`docs(pi-wechat-gateway): 修正 now/urgent 语义与 SKILL 前置`、`docs(pi-auto): docs 路径与内存态事实`、`docs(pi-agent-handoff): SKILL 换掉 grow_loop 例子`、`docs(plans): gate-docs 机检化`。
