# PLAN — 自研插件审计 第 7 轮（2026-12-09）

依据：第 6 轮审计（`.pi/plans/plugin-audit-20261208/REPORT.md`）与配合审计（`.pi/plans/plugin-cooperation-audit-20261209/REPORT.md`）
的残留项 + 上一批（`plugin-cooperation-p2-20261209`，已发布：kit 0.2.0 / auto 2.1.0 / handoff 0.4.1 / si 0.5.2 /
write-guard 0.3.5 / wechat 0.6.1 / mailbox 0.7.1）改动本体的回归面。

**用户本轮授权**：默认可以 bump 版本、发 npm、commit、双推送、公开快照（不必逐条问）。
**本轮先审计、后改造**：wave A 只读取证（4 条 reviewer lane）→ L0 裁定 → wave B 派 worker 落地。

## L0 已实测基线（2026-12-09 12:0x）

| 项 | 读数 | 命令 |
|---|---|---|
| 工作树 | 干净（HEAD `933c757`） | `git status --short` |
| 本批门（P2） | pass=37 fail=0 skip=0 | `bash .pi/plans/plugin-cooperation-p2-20261209/gate.sh --lane all` |
| 契约门 | 25/0 | `node pi-mailbox/bin/contract-check.mjs` |
| 第 6 轮门 | 48/0 skip=13 | `.pi/plans/plugin-audit-20261208/gate.sh --lane all --fast` |
| monorepo 门 | 26/0 skip=5 | `.pi/plans/monorepo-20261206/gate.sh --fast` |
| 生成物 | 无漂移 | `python3 build.py --check` |
| typecheck | rc=0 | `npx tsc -p tsconfig.json --noEmit` |
| docs-health | 0 FAIL / 0 WARN | `~/.pi/agent/bin/docs-health --brief` |
| **版本三方** | 11/12 包本地 == npm == registry == 快照；`pi-undo-stack` 本地 0.1.4 / npm 0.1.3 / registry 0.1.3（已写「本地 0.1.4 未发布」⇒ 不存在照抄装不上，A4-F13 更正） | `npm view pi-undo-stack version`；`grep pi-undo-stack registry.tsv` |
| 网关 | green，近 15 min 429=0 | `ustc-pool status` |
| 包测试基线 | auto 93 · handoff 81 · mailbox 62+1skip · si 43 · reload 18 · undo 14 · context 13 · web-search 45 · mcp 14 · kit 23 · write-guard 72 · wechat 84+1skip（全 fail=0） | 逐包 `node --test <pkg>/test/*.test.mjs` / `npm test -w` |

## wave A lane 表（只读，不改产品代码）

| lane | 边界 | 要回答的问题 |
|---|---|---|
| A1 | `pi-auto/src/units/session/settle.ts`、`units/boot/index.ts`、`units/timer/**`、`src/contract.ts`、`pi-plugin-kit/index.mjs`、`pi-mailbox/src/delivery.ts` | 上一批改动是否引入新死角（重复 armIdle / 状态机不可达 / mergeBatch 语义边界 / contract 收窄对已发布消费方的影响） |
| A2 | `mcp-stdio-server/`、`pi-plugin-kit/`、`pi-reload-queue/`、`web-search/`、`context-meter/` | 这 5 个包从未做深度审计：死分支 / 名不副实 / 错误处理 / 宿主 API 漂移 / 发布面缺依赖 |
| A3 | `~/.pi/agent/state/**`、`~/.pi/agent/logs`、systemd --user | 生产运行态取证：audit.log 事件全量统计、死件、无声失败、服务健康 |
| A4 | `registry.tsv`、`README.md`、`sessions.md`、`.github/workflows/ci.yml`、`scripts/`、`pi-plugins-src` 快照 | 发布/文档/门犬面：版本四方一致、门犬覆盖缺口、CI 与 workspaces 对齐 |

产物：`.pi/plans/plugin-audit-round7-20261209/lanes/<lane>/FINDINGS.md`（每条 finding：锚点 `file:line` + 可复跑命令 +
严重度 P0/P1/P2/P3 + ≤15 行修法 + 「值得做/风险」；≤25 条，按性价比排序）。

## 纪律

- wave A 只读：不 `npm install`、不改产品代码、不 commit、不 `/reload`；所有外部命令套 `timeout -k`。
- 结论必须指回命令或 `file:line`；推断写「未验证」；不自报绿。
- 每 lane 回报 ≤20 行（结论一行 + 计数 + 产物路径 + 待裁定分歧）。

## L0 裁定（wave A 回执后，2026-12-09 12:4x）

回执读数：A1 P1×1/P2×4/P3×9；A2 P1×1/P2×11/P3×10；A3 P1×2/P2×4/P3×4；A4 P1×4/P2×8/P3×4。
**采纳 50 条，明确不做 6 条**（下列），其余按 P3 就地小额修。

已定决策（lane 不重新讨论）：
1. **boot 陈旧 INBOX（A1-F1）**：只归档陈旧指令，**继续拼简报投 `pointers`**（指针是工作面入口，不能连带丢）。
2. **aborted 后是否续推（A1-F13）**：**不改行为**（人按 Esc 就该停）；只补 `idle-cleared reason=outcome` 观测。
3. **`escapeMode`（上批残留）**：**不删**。`pi-hub` 的 `REQUIRED_CORE_API=3` 是硬校验，删它要连带抬 hub 依赖到 0.6.0；
   本轮只在 si README 冻结面表里标注「已无产品调用，等 CORE_API_VERSION 4 与 hub 同步删」。
4. **`mergeBatch` 同引用双计（A1-F12）**：**不修**（两个调用方都不可能触发：`readdirSync` 唯一名 / `Map` 唯一键），记残留。
5. **`pi-plugin-kit` 代码本轮不改**（只改 README）：避免 5 个消费者精确 pin 对齐与二次发布；`kit.mergeBatch` 行为不动。
6. **`pi-undo-stack` 0.1.4 发布**：A4 确认 registry 已写 0.1.3（基线行按 A4-F13 更正），本轮发 0.1.4 并补 tag。
7. **交棒确认协议（A3-P1-1 / P2-2）冻结**：`<agentDir>/state/agent-handoff/last-handoff.json`，
   `{fromPid, fromSessionId, cwd, at}`（原子写、覆盖式、只留最后一次）。
   - handoff 侧：派发 `/handoff-new` 成功即写该文件 + `audit {event:"dispatch", via:"auto"}`；`session_start` 读到 ⇒ `audit {event:"swapped"}` + 删文件。
   - auto 侧：`session_start` 读到且 `fromPid !== process.pid` ⇒ `audit {kind:"renew-handoff-done"}` + 删文件。
   两侧字面量必须逐字一致（gate 对拍 `last-handoff.json` 与 `fromPid`）。
8. **`kit.once` 单点（A2-F9）**：`pi-auto/src/kit/schedule.ts` 的 `once` 改 `export { once } from "pi-plugin-kit"`（`every/cancel` 留本地）。
9. **peerDependencies 下限（A2-F22）**：`context-meter` / `pi-reload-queue` / `pi-agent-handoff` / `web-search` 一律 `>=1.8.0`（本机实测版本）。
10. **门犬载体（A4-F2/F3/F4/F6/F7/F8/F10）**：新建 `scripts/check-release-face.sh`（版本四方 / registry 用例数 / legacy 软链 /
    systemd 单元 / 快照 verify），由本批 gate 的 w6 lane 与 CI 调用；`C25/C26` 进 `contract-check.mjs`（跨仓契约文件里）。
11. **archive 门假红（A4-F11）**：删 `A:pi-auto 无 renameSync 副本`（20261208 门已用「同文件成对」的正确形状覆盖）。

## wave B lane 表

| wave | lane | 边界（只改这些） | 条目 |
|---|---|---|---|
| 1 | w1 | `pi-auto/src/units/{session,boot,timer,bg}/**`、`pi-auto/src/kit/{schedule,paths,wake}.ts`、`pi-auto/test/**`、`pi-auto/README.md`、`pi-auto/CHANGELOG.md` | A1-F1/F2/F3/F4/F5/F6/F7/F8/F11、A3-P1-1/P1-2/P2-1、A2-F9/F10、A3-P3-4 |
| 1 | w2 | `pi-plugin-kit/README.md`、`pi-plugin-kit/CHANGELOG.md`、`pi-mailbox/src/{delivery,gc}.mjs`、`pi-mailbox/test/**`、`pi-mailbox/README.md`、`pi-mailbox/CHANGELOG.md`、`pi-mailbox/bin/contract-check.mjs` | A1-F9/F10、A2-F4/F16、A3-P3-1、A4-F2/F4、A4-F9 |
| 1 | w3 | `pi-agent-handoff/{extensions,src,test}/**`、`pi-agent-handoff/{README,CHANGELOG,package.json}`、`pi-session-integrity/{README,CHANGELOG}.md` | A3-P2-2 + 决策 7 写侧、A2-F22、决策 3 |
| 1 | w4 | `context-meter/**`、`pi-reload-queue/**`、`pi-wechat-gateway/{src,test}/**` + 各 `CHANGELOG.md` | A2-F1/F2/F3/F15/F18/F22、A3-P2-3 |
| 1 | w5 | `web-search/**`、`mcp-stdio-server/**` | A2-F5/F6/F7/F8/F11/F12/F13(`files`)/F14/F17/F19/F20/F21 |
| 2 | w6 | `registry.tsv`、`README.md`、`sessions.md`、`build.py`、`.github/workflows/ci.yml`、`.pi/plans/monorepo-20261206/{gate.sh,pkgjson-expected/**}`、`.pi/plans/archive-and-design-remediation-20261208/gate.sh`、`scripts/check-release-face.sh`（新） | A4-F3/F5/F6/F7/F8/F10/F11/F14/F15、A2-F13 基线快照 |

## wave C（L0，授权内）

bump + 发布顺序：`mcp-stdio-server 0.2.0` → `pi-undo-stack 0.1.4`（首发）→ `pi-auto-unattended 2.1.1` /
`pi-mailbox 0.7.2` / `pi-agent-handoff 0.4.2` / `context-meter 0.1.5` / `web-search 0.3.3` / `pi-wechat-gateway 0.6.2`；
`pi-reload-queue 0.1.1` 仍不发 npm；`pi-plugin-kit` / `pi-session-integrity` / `pi-file-write-guard` 本轮无代码变化不发布。
之后：tag、双推送、公开快照重导 + 干净装验证。
