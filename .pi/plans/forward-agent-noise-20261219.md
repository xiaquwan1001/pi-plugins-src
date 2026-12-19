# 转达：y700-elden agent 退化审计（插件侧遗留项，2026-12-19）

> 来源：`/home/xuqianhui/y700-elden/reports/agent-degradation-audit-20261219.md` §4/§8；本机已完成规则/技能/项目侧清理，插件代码未改。
> 相关既有报告：`.pi/plans/handoff-interference-20261219/REPORT.md`、`.pi/plans/{intrusion,minimal-intrusion,intrusion-sharing-split}-audit-20261219/`。

## 待 plugin 侧处理（仍未关闭）
1. **pi-auto next marker 生命周期（P0）**：裸 `off` 不清旧 marker；watcher 只看同 cwd live-owner（12-19 09:56 过期 K0/K1 kickoff：04:55 落盘、167 次 skip、09:56 消费）。建议：同 cwd 裸 `off` 清/标 superseded 旧 marker；watcher 忽略同链已完成或早于最近 handoff 的 marker；handoff 成功已 clearNextMarker，但裸 off 路径缺失。本机已归档 2 个 >8h 旧 marker（`state/auto/next.archived-20261219/`），仍剩 2 个 17:57/17:59 当日 marker。
2. **pi-agent-handoff brief-compose（P1）**：`src/brief-compose.ts:129` 仍只认参数 acceptance（正文已有验收仍报缺）；`human` 手写 brief 路径未并入 closing/审计；next marker 全文重复两遍 + 同链不消解；脏工作区跨批重复；brief >8KiB 无警告；pointer 文案顺序。详见 handoff-interference REPORT N2–N6。
3. **pi-auto-bg（P1）**：`src/index.ts:168,205,230` 仍内联 `slice(-800)` 日志尾 → 改路径+rc+下一步，尾部走 `auto_bg tail`。
4. **包内技能**：`skills/agent-handoff/SKILL.md` description 166 字符（>120），建议压 ≤120 或设 `disable-model-invocation: true`；`council-mode`（pi-subagents 包）description 184 字符同理（转 pi-subagents owner）。
5. **pi-hub（P1，已另投 mailbox）**：非交互会话 `sudo_exec` 报 requires an interactive session（25 会话 13 次）应标 human-gate；`pi:restart:resume` 打断 5 会话/13 次。

## y700 已完成（供参考，无需重做）
- 规则：权限/交互终端缺口=人工门不得绕过（项目 AGENTS + AGENT-OPS §1；全局规则 20/USER.md）；全局规则 15/session-loop 旧默认值改对（auto 默认关/夜间关/三档交接线）。
- 技能：全局 22 个低使用技能 + 项目 4 个设备技能设 `disable-model-invocation: true`（仍可 /skill:/read）；`SKILLS-INDEX` 重生（43 技能，23 个自动=否）。
- 降噪：`.pi/write-guard.json` 关 bash 重定向/tee/sed 告警（保留 dd/truncate block + write/edit 门）；`PI_SCRIPT_EXEC_WARN=off` 写 environment.d + set-environment。
- 归档：Denial 线 21 篇报告 → `archive/20261219-denial-line/`（引用已批量改写，reports/README 重生 1701 篇）；r140 §3 标作废；旧 minbase 行标禁止作基线（out 目录是 doctor §29 活依赖，未移动）。
- `pi-config-sync` 加默认模型 allowlist 守门（非 custom.ustc-pool/* 拒绝提交）。
