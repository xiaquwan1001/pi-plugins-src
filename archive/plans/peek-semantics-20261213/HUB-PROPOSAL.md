# HUB-PROPOSAL：hub 侧 peek 语义（打开 ≠ 写者）

> 状态：已协商（agreed，2026-12-13T13:24:50+08:00）。Q1 走方案 B（前端按需连 SSE，不做 peek 投影）；
> 方向 A 的 viewer 契约见 NEGOTIATION.md 的「A 的验收前提」节。
> 下文 §证据表 / §代价 / §分叉结论为只读复核事实，**不随协商结论变动**；§方向 B 现降级为备案。

**问题一句话**：hub Web 打开会话时无条件 `GET /v1/sessions/:id/events`，该路由走写路径闸门
`requireLive()` ⇒ `registry.open()` ⇒ spawn 一个 pi 子进程抢 owner 指针，于是「看一眼」＝成为写者，
把桌面 TUI / 手机端推成 `409 attached_read_only`。

## 证据表（实测行号，非 PLAN 原记录）

| path:line | 说明 |
|---|---|
| `web/sessions.js:356` | `connectStream()` 在 `loadSession()` 结尾**无条件**调用（不在任何「点发送」分支里）|
| `web/net.js:138` | `connectStream` 直接 `url: /v1/sessions/${id}/events`，`since:0` |
| `src/server.mjs:2097-2101` | `GET .../events` 分支：`:2100 await requireLive(registry, sessionId)` → `:2101 sse(...)` |
| `src/server.mjs:949-957` | `requireLive()` 注释自称「写路径的统一闸门」；`:956` 落到 `registry.open(...)` |
| `src/registry.mjs:100-102` | `open()` 先 `get()` 复用已有对象（所以重复连不重复 spawn，但**首次必 spawn**）|
| `src/registry.mjs:138-145` | attach 判据：`ownerState?.alive && owner.pid !== process.pid` ⇒ `AttachedSession`，否则 `createSession`（spawn）|
| `src/pi-session.mjs:192-199` | `start()` 里 `:194 #assertOwnerFree()` → `:199 spawn(spec.file, spec.args)` |
| `src/pi-session.mjs:181-190` + `:41-49` | `#assertOwnerFree` 走 `ownerConflict(file,{childPid})`：豁免 `process.pid` **和** 自己的 pi 子进程 pid |
| `src/attached-session.mjs:493-504` | `command()`：只读命令走投影，其余落到 `#readOnlyError` → `:499-502` `409 attached_read_only` |
| `src/attached-session.mjs:597` | 扩展 UI 对话框同码 409 `attached_read_only`（第二个站点）|
| `src/attached-session.mjs:138` | `this.mode = "attached"`（构造函数赋值，**不是** 409 站点）|
| `web/panels.js:37-46` | **先例**：注释 `:39` 明写「`GET .../thinking` 走 requireLive ⇒ 非 live 会被 spawn」；`:46` 非 live 改打全局 `/v1/thinking` |
| `src/server.mjs:2372-2373` | `GET /v1/thinking`（未开会话的默认档位）——全局、不碰会话 ⇒ 不 spawn |
| `src/server.mjs:2283-2291` | 第二个先例：`POST /command` 对 `/help` **先**回答再 `requireLive`，明确「不需要拉起 pi」|
| `src/server.mjs:2304-2310` | 第三个先例：`POST /lease` 只 `touch()`，注释「绝不 spawn」|
| `docs/PROTOCOL.md:280-281` | 契约文字：「这些请求不会 spawn `pi --mode rpc`、不查 owner 指针、不占 `MAX_LIVE`」；「写接口与 `/events`、`/export`、`/fork` 仍需 live」|
| `docs/PROTOCOL.md:331` | `source:"attach"` = attach 模式的文件投影（tail ≤500 ms），**去重由客户端做**（`pending` 文本 + 120 s 窗口）|
| `src/config.mjs:46` / `:55` | `IDLE_MS` 10 min（看一眼占 10 分钟槽）/ `EVICT_IDLE_MS` 30 s |
| `src/session-owner.mjs:38,55` | `REQUIRED_CORE_API = 3`，且 `=== 3` 精确相等才认 core；不匹配 ⇒ `no-core(...)` ⇒ fail-open 到 spawn |

**两个判据已分叉（这是本提案要收口的核心）**：`registry.mjs:139` 只豁免 `process.pid`；
`pi-session.mjs:41-49` 还豁免自己的子进程 pid。同一句「谁是写者」被独立实现了两遍，
`peek` 一旦引入，两处必须共用同一判据，否则会出现「attach 判只读、spawn 判可写」的死循环。

## 方向 B：最小改动面（hub 侧三处）

1. `src/server.mjs:2097` 的 events 分支：`requireLive` 之前先判「是否已有活 owner」。
   有 → 不进 `requireLive`，改走 `mode:"peek"` 的**文件 tail 投影**（复用 `AttachedSession` 的
   `readHistory`/`#state`/`thinkingOf` 那套投影函数，但不构造 `"attached"` 语义对象）；无 → 现有逻辑不变。
2. `src/registry.mjs` 旁路表：`open()` 增加 `peek:true` 分支，产出 `PeekSession`（只读投影，
   不进 `this.live`、不占 `MAX_LIVE`、不被 `reap` 当作可达空闲对象）——理由见 `config.mjs:46`。
3. `web/sessions.js:356`：点开只连 peek；**用户点发送**（`POST /prompt`）时才 `POST /v1/sessions`
   升级为真 live（spawn）。升级后前端重连 events，`since` 归零。

附带（不改语义）：`docs/PROTOCOL.md:281` 那句「`/events` 仍需 live」必须同批改成
「`/events` 有活 owner ⇒ peek（不 spawn）；无 owner ⇒ live」，否则契约与实现打架。

## 明确代价（我们不打算藏）

- **丢 token 级流式**：peek 走文件 tail，只有落盘后的整条消息，没有 `text_delta`/`thinking_delta`。
- **丢 `tool_progress`**：工具进行中的中间态在 jsonl 里没有独立记录，peek 期间看不到。
- **延迟**：镜像滞后一个 tail 周期 + 落盘时刻；与 attach 模式同一量级（`PROTOCOL.md:331`）。
- **升级瞬间必须去重**：由 peek 转入 attach/spawn 时会回放，沿用**已有**口径
  `source:"attach"` + 客户端 `pending` 文本 + 120 s 窗口（`PROTOCOL.md:331`），不新增服务端判重表。

## 与插件侧方向 A（延迟认领）的接口约定

- **`CORE_API_VERSION` 保持 3**。理由可验：`session-owner.mjs:38,55` 用 `=== 3` 精确相等，
  升 4 ⇒ `core = null` ⇒ `readOwner` 退化 ⇒ `no-core(...)` ⇒ hub 判「无指针」⇒ **fail-open 到 spawn**，
  比现状更糟。语义变化靠本协商件通知，不靠版本号。
- **owner 指针始终存在，变的是 `mode`**（对方硬前提，已 agreed）：`session_start` 后指针就在，
  `mode:"viewer"`；首次真正要写才升 `mode:"owner"`。pid/心跳/TTL 全不变。
  若改成「首写前连指针都没有」，hub 读 `no-pointer` 会 spawn 第二个 pi ⇒ 双写。
- **viewer 不计写者**：`claimIsWriter()` 只看 `mode:"owner"`；hub 升级写者前仍须跑一次
  `ownerConflict(...)`（`pi-session.mjs:41`），宁可 409 也不双写。
- 落地顺序：A 先发（viewer 只表态不写，对 hub 向后兼容）→ hub 再收紧 CI 依赖（Q3）。

## 三问（均已答复，逐字见 `NEGOTIATION.md`）

- **Q1** → 前端收口（打开走 `/history`+`/marks`，要写/要实时才连 SSE）；peek 投影带四条准入条件降级备案。
- **Q2** → 自动升级 + 常驻提示「发送即接管」+ 响应只增 `claimed:true`；另一处 owner 真在写仍 409。
- **Q3** → 精确 pin 采纳；`contract-check`不当 hub CI 门，改 `npm ls` 断言 + `test/plugin-core-api.mjs`。
