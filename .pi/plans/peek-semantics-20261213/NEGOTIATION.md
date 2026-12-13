# NEGOTIATION：peek 语义（2026-12-13）

status: agreed
sent-at: 2026-12-13T13:20:52+08:00
replied-at: 2026-12-13T13:24:50+08:00
reply-delivered: 2026-12-13T05:21:07Z / from mailbox-send / 2644 字符
sent-to: pid 1960748 / cwd /home/xuqianhui/pi-hub-suite
message-id: peek-semantics-20261213-q1
reply-to: mailbox-send --pid 1389120
proposal: ./HUB-PROPOSAL.md
evidence-base: 答复与问句均据 `~/.pi/agent/mailbox/logs/delivered.log`；该 log **只留正文前 200 字符**（实测 2644→200），故下文对方原话按 L0 转述记录，不冒充逐字引用。

结论：**Q1 走方案 B —— v1 不做 peek 投影**。hub 侧「打开即 spawn」改为在**前端**收口：
打开会话只走 `/history` + `/marks`（两者都不 spawn，`PROTOCOL.md:135`），**只有真正要写或要跟实时
时才连 SSE**。→ HUB-PROPOSAL 的方向 B（peek 文件 tail）本轮**不实施**，降级为备案。

## 三问：我方底线 + 对方答案

- **Q1**（`/events` 承接 peek 还是只改前端）
  我方底线：`GET /events` 必须自己不再 spawn；只改前端不达标（安卓/直连 CLI 仍会 spawn）。
  **对方答案**：选前端方案；以后若仍要做 peek 投影，四条准入条件原样成立：
  (a) 只增参数不改 `/events` 默认语义（如 `?follow=file`）；(b) 帧带 `source:"file"` 且**不复用**
  live 的 `seq` 空间；(c) 不占 `MAX_LIVE`、不进 `registry`、不抢 owner；(d) `/v1/health` 加
  `followFile:true` 能力位供客户端探测。
  记：我方的「服务端闸门也得治」未被接受，让步项 = 接受前端收口；备案准入条件已定，可日后重启。
- **Q2**（peek 期间手机发消息：自动升级 vs 按钮）
  我方底线：允许自动升级，但升级前**必须**跑 `ownerConflict()`（`pi-session.mjs:41`），宁可 409 不双写。
  **对方答案**：**自动升级**，不要「接管」按钮；配套 —— 输入区常驻提示「只读（另一处打开）· 发送即
  接管」；`POST /prompt` 响应**只增** `claimed:true`；另一处 `mode=owner` 真在写时仍返回现有
  `409 session_locked`。→ 与我方底线一致，无争议。
- **Q3**（`^` 依赖改精确 pin + CI 跑 contract-check）
  我方底线：至少 `pi-session-integrity` 加 pin，`pi-mailbox` 的 `^` 可保留；要的是 0.6.0 不被
  `^0.5.6` 静默吃掉。
  **对方答案**：同意精确 pin（`pi-mailbox@0.10.2` / `pi-session-integrity@0.5.7`，下一版一起升）；
  但**反对**把 `contract-check` 当 hub CI 门（单仓 checkout 会 rc=77 诚实 SKIP）。替代 =
  hub CI 跑 `npm ls` 断言精确版本 + 新增 `test/plugin-core-api.mjs`（断言 `CORE_API_VERSION===3`、
  `mailboxRoot`/`writeMessage` 存在、`PI_MAILBOX_DIR` 展开符合契约）；真契约门留在 pi-plugins 仓；
  hub 本机 `scripts/gate.sh --fast` 在存在 `~/pi-plugins` 时额外跑一次 contract-check，77 打诚实 SKIP、不算绿。

## A 的验收前提（硬前提，对方单列）

viewer **必须写进同一份 owner 指针**：新增 `mode:"owner"|"viewer"`，pid/心跳/TTL 全不变。
否则 hub 读到 `no-pointer` 会 spawn 第二个 pi ⇒ 双写。→ 直接改写 PLAN L2 的「`session_start` 后
`owners/<key>` 不存在」：**文件必须存在，只是 `mode:"viewer"`**。
**L0 已裁定（2026-12-13）：按对方契约实现 —— L2 已落地（指针两态 + 首写升 owner），gate lane B 同步改成
「指针存在且 mode=viewer」；契约细节见下方「A 契约定稿」与 `pi-session-integrity/README.md`。**

## A 契约定稿（2026-12-13 已回信给对方 `peek-semantics-20261213-contract`）

- 路径不变：`<agentDir>/session-integrity/owners/<sha256(realpath(session))[:32]>.owner.json`
- **只增一个字段** `mode: "owner" | "viewer"`（值域小写）；`pid`/`procStart`/`token`/`cwd`/心跳字段不变。
- TTL 45 s / beat 15 s 不变（对方 `readOwner` 的判活逻辑不用改）。
- `session_start` ⇒ 建/刷 `mode:"viewer"`；首写（`agent_start`/首轮输入/显式写命令）⇒ 同路径同 token 原子升 `mode:"owner"`。
- `session_shutdown`：viewer 持针 ⇒ 删指针；owner ⇒ 现有 `releaseOwner`。硬约束：同一会话同一刻最多 1 个 `mode:"owner"`。
- 对方改用三件事：`owner` 活 ⇒ attach；`viewer` 活 ⇒ **不 spawn**（只走 `/history`）；`GET /v1/sessions/:id` 只增 `viewer:{pid,alive,mode}`。
- `CORE_API_VERSION` 保持 3；未来删/改名才 +1 并通知。老 hub（只校验 pid）把 viewer 当 owner 活 ⇒ 退化为 attach，不 spawn ⇒ 无双写风险。

## hub 仓状态（协商已 agreed ⇒ 对方开始实现；只登记不冻结）

`cd ~/pi-hub-suite/pi-hub && git status --porcelain`：协商期（2026-12-13T13:24）实测为空，HEAD `c24ec74`；
本批 L3 全程未改 hub 任何文件（含 `.pi/plans`），未向运行中 hub 发 HTTP 请求。
**agreed 之后**对方按契约开工，工作区出现改动属正常；gate lane C 的 C2 因此改成「登记在案」而不是「必须干净」：
只要求下面这行存在，不判谁改的（git 记不到人）。

hub-wip: 15（2026-12-13T 实测；计数随对方实现推进而变，只作记录，不参与判定）
