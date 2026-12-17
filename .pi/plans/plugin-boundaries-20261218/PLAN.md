# PLAN —— 插件协作关系 / 边界 / 职责理顺（2026-12-18）

> 今日目标：把「哪些事归谁、消息/正文/传输各在哪层、同名物是否真重复」写清楚，并给出可机检的边界裁定。
> 本文先交审计与裁定草案；标「待裁定」的三条需要用户确认 owner 后再改代码/门禁。

## 0. 结论摘要

- `kickoff` 在 4 处出现，但是 3 层同名物（正文 / 任务底稿 / 传输字段）+ 信封由投递方拼。
  **不单独立包**；边界按「信封归投递方、正文归触发源、传输字段归 pi-peer-agent」写死。
- 查出 3 个真边界疑点（均有代码证据）：
  1. **复用空闲会话判据两份且语义分叉**（pi-peer-agent `pickReusablePeer` vs pi-taskboard `reusableSessionFor`）——建议单一裁定。
  2. **hub 端点解析两份同式独立实现**（pi-agent-handoff vs pi-peer-agent），无对拍门禁——建议进 contract-check。
  3. **kickoff 信封标签跨仓两处拼**（本地 `notifyTag` vs 仓外 hub 字面量），本机无门禁——记录为跨仓契约，不做本地包。

## 1. 协作关系现状图（证据）

```
触发              产正文                    传输/拉起                 建会话/投递            收件侧
pi-auto(到线) ─┐
手工 /handoff ─┼→ pi-agent-handoff ──┐
session_handoff┘   brief.ts/compose   │ (provider symbol pi.handoff.provider)
                                       ├→ POST /v1/handoff (pi-hub，仓外) ─→ 新会话首条消息
pi-taskboard pump ─ buildBrief ─┐      │
mailbox-send ──── 原文 ─────────┼→ pi-peer-agent ──(hub transport)──┘
handoff-watch(仓外) ────────────┘   CLI --kickoff / spawn()

pi-auto ──auto_switch off+next──→ state/auto/next/<sha8>.json ──→ handoff-watch(仓外)
pi-taskboard pump ──mailbox-send──→ pi-mailbox inbox ──→ 活会话（复用路径）
```

职责分层的既有真源：`docs/ownership.md`（事件、状态根、工具名、契约面）+ `pi-mailbox/bin/contract-check.mjs`（C1–C32）。

## 2. kickoff 裁定（不独立成包）

| 层 | 定义 | owner | 现状位置 |
|---|---|---|---|
| 信封（`【pi:handoff:kickoff】 # goal` + 尾巴） | 投递面，机械区分用 | 投递方：TUI 路径 pi-agent-handoff；hub 路径 pi-hub（仓外） | `pi-agent-handoff/src/brief.ts`（`buildKickoff` / `buildPointerKickoff` / `POINTER_HINT`）；`pi-peer-agent/src/transports/hub.mjs` 注释「头由 hub 拼」 |
| 正文（brief） | 自包含任务正文，长度/归档归它 | 各触发源 | handoff `brief.ts`+`brief-compose.ts`；taskboard `pump.mjs:157 buildBrief`；mailbox 原文 |
| 传输字段 `kickoff` | 只是字符串，校验+透传，**不拼标签** | pi-peer-agent | `policy.mjs:77 kickoffText`；`spawn-api.mjs` |

- 共享的只有来源标签：`pi-plugin-kit` 的 `notifyTag("handoff","kickoff")`（已在 kit，不新增）。
- 长度口径分层：hub 下限 40 字符（`pi-peer-agent/src/transports/hub.mjs HUB_MIN_BRIEF_CHARS`）；brief 32 KiB（handoff，C15 机检）；`maxKickoffBytes`（peer-agent env）。
- 不独立成包理由：① 正文各生产者语义不同，抽公共库会把 handoff 文案与 taskboard 领取协议耦合；② kit 是零语义叶子，塞交接协议要 11 包 repin；③ 信封另一半在仓外 hub，为一行字符串头引 npm 契约+版本协商不划算。

## 3. 三个边界疑点（证据 + 建议裁定）

### 3.1 复用空闲会话判据两份且语义分叉（P1）

证据：
- `pi-peer-agent/src/state.mjs:277 pickReusablePeer`：`if (peer.busy === true) continue; return peer;` ⇒ `busy===undefined`（字段缺失/旧名册）被当可用。
- `pi-taskboard/src/mailbox.mjs:187 reusableSessionFor`：`if (entry.busy !== false) continue;` + 排除子代理 run 会话 + 排除已用；且复用投递走 `--session-id` + 幂等 `--id taskboard:dispatch:...` + `--pin`（`mailbox.mjs:219`）。
- `pi-peer-agent/src/spawn-api.mjs:303 deliverViaMailboxSend` 只传 `--pid` + 正文（入参里的 `sessionId` 未用于 `--session-id`，也无幂等 id）——`--reuse-live` 与 taskboard 复用不是同一条语义。

建议裁定（待用户确认）：
- 「可复用」唯一判据 = **`busy === false` 严格空闲** + 排除子代理归档会话 + 同 cwd realpath（taskboard 口径）；
- pi-peer-agent 的 `pickReusablePeer` 对齐该判据；`deliverViaMailboxSend` 补 `--session-id`（有则带）与调用方幂等 id（防 hub/重试重复投递）。
- 机检：contract-check 新增一项对拍两包「可复用示例表」行为一致（阳性 busy=false 必中；阴性 busy=true/undefined/子代理必不中）。

### 3.2 hub 端点解析两份同式独立实现（P2）

证据：
- `pi-agent-handoff/src/providers/hub.ts:87 resolveHubEndpoint` 与 `pi-peer-agent/src/transports/hub.mjs resolveHubEndpoint` 同优先级（`PI_HUB_URL` > `listen.json` > 回环默认；token `PI_HUB_TOKEN` > `token` 文件），代码各一份。
- `pi-hub-status/src/status.ts:53 resolveHubTarget` 是第三份但口径不同（`PI_HUB_HOST`/`PI_HUB_PORT`，对齐 hub 监听面，用于 `/hub` 只读展示）——不算重复，需在 ownership 注明「不同问题、不合并」。
- 现状无 contract-check 项对拍前两份的 env 优先级/默认端口/归一化（`0.0.0.0`→回环）。

建议裁定：
- 两包保持独立实现（PLAN §10 已定：独立发布，不合并），但**加机检对拍**：用同一组 env/文件夹具喂两个 resolver，比较输出（url/token/tokenSource）；新增一项 C-check。
- `pi-hub-status` 在 ownership 契约面表注明「只读展示面，口径=hub listen，不参与 spawn 解析」。

### 3.2-附：hub 侧 2026-12-18 已确认（mailbox 回复）

- 信封 owner：确认维持「hub 拼信封、brief 原文透传」；`kickoffText` 固定形状（`【pi:handoff:kickoff】 # <goal 或（未指定目标）>` / `[交接] 来自会话 <from|unattached>（cwd: …）` / 有 goal 时 `目标：<goal>` / 空行后 brief 原样）；`GET /v1/handoff` 固定 `{available:true, provider:"hub", mode:"rpc", minBriefChars:40, maxBriefBytes:32768}`（依据已装 `pi-hub-server@0.59.0`）；无改形计划，要改会先通知本仓。
- 端点解析：确认两包保持独立实现，hub 无统一客户端计划；补充：hub 监听面优先级 = serve flag > `PI_HUB_HOST`/`PI_HUB_PORT` > `listen.json` > 默认；`PI_HUB_URL`/`PI_HUB_TOKEN` 是 hub spawn 注入子进程的（`pi-hub-server@0.59.0 src/pi-session.mjs:116-121`）；attach 会话不注入窄令牌，回退主 token 文件；contract-check 对拍需覆盖这两条 + `minBriefChars/maxBriefBytes` 与 hub capability 一致。

结论：无需 hub 侧改代码；本仓只需按上述落地 contract-check 项（待 B2）。

### 3.3 kickoff 信封标签跨仓两处拼（P3，记录不改码）

- 本地：`pi-agent-handoff/src/brief.ts` 用 `notifyTag("handoff","kickoff")` 生成 `【pi:handoff:kickoff】`；pointer 模式只把 `pointerBody` 发 hub（`src/provider.ts:336`），由 hub 拼头。
- 仓外：`pi-hub-suite` 不在本机（`~/pi-hub-suite` 不存在）；按 `pi-peer-agent/src/transports/hub.mjs` 注释，头由 hub 拼。
- 结论：作为跨仓契约写进 `docs/ownership.md`（投递方拼信封），不在本仓建包；若以后改 tag 文案，需同步 pi-hub 仓（跨仓变更单）。

## 4. 文档落点

- `docs/ownership.md` 新增小节「5. 协作链与 kickoff 三层」：上述表 + 三条裁定；不改现有 §1–§4 表结构与 G1–G4 判定（`tools/boundary-gates.mjs` 只解析既有标记段）。
- 裁定 3.1/3.2 的机检加到 `pi-mailbox/bin/contract-check.mjs`（新 C 编号顺延，注意注释登记表与 `--check` 输出）。

## 5. 实施批次（待裁定后执行）

- B1（需用户裁定 3.1）：改 `pi-peer-agent/src/state.mjs` + `src/spawn-api.mjs` + 用例（含阴性：busy 缺失/子代理不命中），跑 `cd pi-peer-agent && npm test`。
- B2（需用户裁定 3.2 是否加 C 项）：contract-check 新增 resolver 对拍；跑 `node pi-mailbox/bin/contract-check.mjs` + `bash tools/verify.sh`。
- B3（文档）：`docs/ownership.md` 加协作链与 kickoff 三层；跑 `pi-plugins refresh`（若 README/sessions 受影响）与 `docs-health --brief`。

## 验收

- `node pi-mailbox/bin/contract-check.mjs` 全绿；`bash tools/verify.sh` G1–G4 全绿。
- `cd pi-peer-agent && npm test`、`cd pi-taskboard && npm test` 通过。
- `docs/ownership.md` 的数字/路径与代码 `path:line` 一致（人工复核 + 必要时 rg 核对）。

## 待用户裁定

1. 3.1 是否以 taskboard 的严格 `busy === false` 口径为唯一判据，并让 pi-peer-agent 对齐（含 `--session-id`/幂等 id）？
2. 3.2 是否把两份 hub resolver 的对拍加进 contract-check（保持两包独立实现）？
