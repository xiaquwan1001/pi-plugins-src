# 第二批落地 REPORT — 2026-12-12

依据：`.pi/plans/plugin-prune-20261212/REPORT.md`；PLAN/门在 `plugin-prune-apply-20261212/`。
执行：3 个 worker（W1/W2/W3）并行，文件互斥；父会话做全局配置、判据修正、台账补行、统一验收与提交。

## 0. 结论

| 项 | 结果 |
|---|---|
| lane 门 | `gate.sh W1` / `W2` / `W3` 全 **PASS** |
| 全仓门 | `bash tools/verify.sh --tests` → **SUMMARY pass=10 skip=0 fail=0** |
| 新边界门读数 | G1 names=9 dup=0；G2 roots=5 violations=0；G3 checked=13 declared=8 violations=0 |
| 阴性控制 | W1：注入重实现（`readFileSync(/proc/<pid>/stat)`）⇒ rc=1 `FAIL W1`；W3：注入两条同名工具 ⇒ rc=1 `FAIL G1:tool:dup_tool 重名 2 处` |
| 全局配置 | `~/.pi/agent/mcp.json` 删 `web-search` 条目（备份 `mcp.json.bak-20261212-151606`，语义差异仅此一条） |

## 1. W1 — 纯副本收回 kit（4 文件，+16/−20）

- `pi-session-integrity/src/proc.mjs`：`procStartTime`/`pidAlive` 变 kit 一行别名（保留 null 契约与 number→string 归一）。
- `pi-agent-handoff/extensions/pi-subagents-support.ts:63`：`agentDirFromEnv` 委托 kit `agentDir(env)`（`~` 例外走 kit `expandHome`）。
- `pi-file-write-guard/src/config.ts:143`：`resolveAgentDir = agentDir`。
- `pi-wechat-gateway/src/state-file.ts`：只留本包 0700 目录 + 0600 包装，原子写委托 kit `writeJsonAtomic`。
- 测试：integrity 44/44、handoff 117 pass/6 skip（既有环境 skip）、write-guard 78/78、wechat 88/88、kit 41/41。

## 2. W2 — slug 假同源 + 台账

- `pi-wechat-gateway/src/slug.ts`：改为 gateway 自有语义，删「与 pi-auto 同源」链。
- `pi-wechat-gateway/test/router.test.mjs`：删动态 import 对拍（原永久 skip），保留固定向量 ⇒ `tests 11 / pass 11 / skipped 0`。
- `registry.tsv`：wechat 声明上限 +2→+1；`pi-hub-status` group `自研插件`→`仅参考`（origin 仍 原创：它确实是原创实现，group 只是台账归属）。

## 3. W3 — 边界不变量与文档

- `docs/ownership.md`（新，90 行）：事件→owner / 状态根→唯一写者 / 注册名→包，三张表；开头写「新增 handler / 状态目录 / 工具名前先改这张表」。
- `tools/boundary-gates.mjs`（新，299 行）：G1 工具名唯一（支持 `--root`/`--only-g1` 供临时目录做阴性控制）、G2 状态根唯一写方（白名单带理由）、G3 skip 上限棘轮。
- `tools/verify.sh`：单入口加三条腿；`--only-g1 [--root <dir>]`。
- 父会话收口：G3 棘轮 wechat `2/2 → 1/1`（与 W2 的 registry 收紧对齐）。

## 4. 父会话补的漂移

- `.pi/responsibility/registration.tsv` 补 `pi-auto event session_tree pi-auto/extensions/pi-auto.ts:99` —— 8b40bac 加 handler 时漏补，registration-matrix 曾红。
- `gate.sh` 两处判据自伤修正：W1 从「函数名匹配」改为「重实现特征」；W3 阴性控制极性 `||` → `&&`（原写法必然判 FAIL）。

## 5. 未做（明确留下）

- 不发布 npm、不动 package.json 版本（本批只改内部与门）。
- `pi-reload-queue` / `pi-undo` / `context-meter` 保持独立（详见上一份 REPORT §3）。
- G1 只覆盖字面量 `name:`；动态 `registerTool(var)` 由 registration-matrix 兜底（已写进 boundary-gates 注释）。
