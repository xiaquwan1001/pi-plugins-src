# 开机拉起后的「指令怎么被消费」——方案 B（v2，复核后裁定版）

状态：**待实施**（本轮只做方案确认，未改任何代码）　最后核实：2026-12-08
复核输入：`REVIEW-hub.md`（95 行）、`REVIEW-plugins.md`（147 行），两份均带 `文件:行` 证据
相关：`pi-hub/src/{boot,pi-session,server}.mjs`、`pi-auto/src/{policy,units,kit}`、`pi-mailbox/src/delivery.ts`、上游 `coding-agent/src/core/extensions/types.ts`

## 0. 分层（不变）

| 归属 | 职责 | 明令不做 |
|---|---|---|
| pi-hub | 何时拉起、拉哪些目录、live/expired/上限判定；**只多一个 bit**「这次是开机 spawn」 | 不读项目文件、不写 `boot-sessions.json`、不生成简报、不留任何消费状态 |
| pi-plugins（pi-auto 新 unit） | `PI_HUB_BOOT=1 && reason=startup` 时把项目里的**一次性指令**与**指针**拼成首轮简报投进本会话，并保证只投一次 | 不 spawn、不改 hub 配置、不解析项目文档文法、不建第二套账本 |

## 1. 复核推翻的四处（v1 写错了，本文已改）

| # | v1 写法 | 复核证据 | v2 裁定 |
|---|---|---|---|
| R1 | 「先注入成功 → 再 rename 消费」 | 扩展面 `sendUserMessage` 返回 **void**，失败只走 `emitError`（上游 `extensions/types.ts:1798-1801`、`agent-session.ts:3568-3574`）；且**绝不能 await**：`AgentSession.prompt()` 会 await 到整轮结束（`:2177-2211`、`:1983-1994`），卡死 `session_start` 与 hub 的 `get_state` readiness | **认领优先**：同步 `renameSync` CAS 认领 → fire-and-forget 注入 → **仅同步抛**时 rename 回 |
| R2 | `consumed/` 与 `ledger.jsonl` 放项目内 `.pi/boot/` | 每个被拉起仓的 `git status` 会长期多出未跟踪项；N 个仓各写一次 `.gitignore` | 落 `<agentDir>/state/auto/boot-consumed/<cwd-slug>/`（复用 `pi-auto/src/kit/paths.ts:57-59` 的 `autoRoot()`），**删掉 ledger**（rename 即 CAS，再叠账本 = 两处真源） |
| R3 | 从 AGENTS.md 解析 canonical open work，缺省探测 `docs/STATUS.md` 头部 | 与 §2 自己「文档文法归项目」冲突；插件猜文法 = 第二套记忆纪律 | 项目显式提供 `.pi/boot/pointers`（纯文本：`path` = 头部 20 行、`path:N` = 前 N 行，零解析零猜测）；**不做任何默认探测** |
| R4 | `GET /v1/sessions` 行 + `?live=1` 行回显 boot；journal 加 `boot=1` | `AttachedSession.snapshot()` 要求与 live 同形（`pi-hub/src/attached-session.mjs:540-557`）；列表行无人消费，`test/session-paging.mjs:180` 还严格比键集；journal 那行只出现在 `pi-hub-boot.service`，unit 名已限定集合 | **只在 `POST /v1/sessions` 的 201 响应回显**；列表/`?live=1` 不带；journal 格式不变 |

## 2. hub 侧最小实现（3 文件 ~10 行，`boot.mjs` 零改动）

| 文件 | 改动 | 要点 |
|---|---|---|
| `pi-hub/src/server.mjs:1541,1557,1559` | 读 `body.boot === true`（只认布尔 true，`"1"`/`1` 当 false，不新增错误码）→ 传 `registry.open({…,boot})` → 201 响应顶层回显 `boot` | 回显是为了让「老 hub 静默丢字段」可观测 |
| `pi-hub/src/pi-session.mjs:78,143` | `this.boot = Boolean(opts.boot)`；env 改 `{...process.env, PI_HUB:"1", ...(this.boot?{PI_HUB_BOOT:"1"}:{})}` | 环境是**在父环境之上新增一项**（`:143` 原文即 `{...process.env, PI_HUB:"1"}`） |
| `pi-hub/bin/pi-hub.mjs:757-770` | open 时带 `boot:true`；读 201 回显，缺失则打 `BOOT warn boot_env=unsupported`；`mode==="attached"` 时打 warn（attach 不 spawn ⇒ boot 位天然不可达）；**配置里任一条有 `prompt` 时再打一次 warn**（与插件简报会双投） | **不许把「无回显」改成 skip**——否则升级期每次开机全跳过（就是今天 `hub_too_old` 事故的翻版） |

- `boot.mjs`（`parseBootConfig`/`planBootSessions`/`executeBoot`）**零改动**：boot 位是 CLI 每次 open 都带的常量，不进 per-entry 配置；`executeBoot` 调 `openSession({cwd,name,model})` 时由 CLI 的闭包补进 body。
- 明确否决「per-entry `env`」路线：`piSpawnSpec` 只回 `{file,args,options}`（`pi-spawn.mjs:54-62`），env 绕不过 `pi-session.mjs:143`；且等于给所有持令牌客户端「任意子进程环境」（可改 `NODE_OPTIONS`/`PI_HUB_PI_BIN`），安全面越界。
- 状态只在内存：不落会话文件、不进 `admin.json`；`resumeAfterRestart` 三道白名单（`admin.mjs:201-209/249/268-283`）自然不带 ⇒ 恢复路径不会重投。
- 契约同步：`README.md:511` 一行；`test/boot.mjs` **43 条断言 0 改**；新增 registry 层 1 条参数化用例；`CHANGELOG.md` 一段；安卓客户端 0 影响（增量可选字段）。

## 3. 插件侧最小实现（新增 ~230 行，无新包、无新依赖）

| 文件 | 增量 | 内容 |
|---|---|---|
| `pi-auto/src/policy/boot-brief.ts` | 新增 ~90 | 纯函数 `assembleBootBrief({inbox, pointers}) => string \| null`；空/空白 ⇒ `null`（不得发空消息）；零 fs、零 pi import |
| `pi-auto/src/units/boot/index.ts` | 新增 ~120 | `onSessionStart`：读 `.pi/boot/pointers` → 读 `.pi/boot/INBOX.md` → 拼 → **同步 rename 认领到 state 目录** → `inject()`（复用 waker，fire-and-forget）→ 同步抛则 rename 回 → `audit`。**只许 `renameSync`+`mkdirSync`，不许 `writeFileSync`**（gate `A:kit 之外无原子写副本`，`.pi/plans/plugin-audit-20261208/gate.sh:181-185`） |
| `pi-auto/src/kit/paths.ts` | +8 | `bootConsumedRoot()`：`<autoRoot>/boot-consumed/<cwd-slug>` |
| `pi-auto/src/kit/wake.ts` | +1 | `WakeKind` 加 `"boot"`（复用 50ms 合并/dedupe/同步抛 fallback/`wake-delivered` 审计） |
| `pi-auto/extensions/pi-auto.ts` | +6 | 装配 port，在既有 `session_start` 尾部（`:104-124`）调一次；**不新增监听器** |
| `pi-auto/test/pi-auto.test.mjs` / `helpers.mjs` | +110 / +3 | G1–G4；`helpers.boot()` 带 `reason`，`OWN_ENVS` 加 `PI_HUB_BOOT` |

三个闸，缺一不可：`PI_HUB_BOOT=1` && `event.reason==='startup'` && `!inChildProcess()`。
- `reason` 取值域 `startup|reload|new|resume|fork`（上游 `types.ts:780-786`）；hub 的 `pi --mode rpc` 不带 `sessionStartEvent` ⇒ **恒为 `startup`**；`reason` 是**进程级**（带 `--session-id` 打开旧会话也是 `startup`），所以同进程 `/new`（reason=`new`）不会二次注入。
- `!inChildProcess()` 免费（`extensions/pi-auto.ts:34` 在注册 handler 前就 return，`kit/paths.ts:50-58` 覆盖 `PI_SUBAGENT_CHILD`/`PI_SUBAGENT_DEPTH`），但必须写进文档：`PI_HUB_BOOT` 会随 env 进 bash 工具与子代理孙进程。
- 老 hub（无 `PI_HUB_BOOT`）：**什么都不做**，但打一条节流审计 `{kind:"boot-brief skip", reason:"no-boot-flag"}` —— 否则「hub 没升级」又要靠猜。
- 与 `units/session/start.ts` 互不 import（分层机检 `pi-auto.test.mjs:985-1012`、`contract-check.mjs:402-437` C8）；不碰 `REARM_REASONS`：简报投完仍不排 idle，要自续轮由 `auto_switch on` 决定。

## 4. 消费语义（v2 定稿）

1. 读 → 拼 → **`renameSync` 认领**（任何 await 之前；多实例并发时只有一方成功，另一方 `ENOENT` ⇒ `skip reason=claimed-by-other`）。
2. 注入（waker，不 await）。
3. **同步抛错** ⇒ `renameSync` 回原位（对齐 `pi-mailbox/src/delivery.ts:306,332-335` 的 `requeueClaimed`）。
4. 审计一行：`{kind:"boot-brief", sha, bytes, inbox:"claimed"|"none", pointers:[…], consumedPath}`；`sha` 只作事后核对，**不作闸**（同一段话再写一次是**新**指令；按内容全局去重会吞掉合法重发）。

接受的一次性损失：认领成功但注入前掉电 ⇒ 少发一次（原件在 state 目录可人工找回）。方向是「宁可少发，不可重发」。

## 5. 待你确认的三件事（确认后才动代码）

1. `.pi/boot/INBOX.md`（一次性指令）+ `.pi/boot/pointers`（指针，`path` / `path:N`）这套项目侧约定，是否三个仓（`Median`、`y700-elden`、`lobcorp-remake-rs`）都照此建？（只建空 `pointers` 也可以，插件没内容就 SKIP）
2. `boot-sessions.json` 继续维持 `prompt` 全空（现在就是这样）；若某天临时写 `prompt`，hub 会 warn「与简报双投」——这样可以接受，还是希望 hub 直接拒绝？
3. 实施顺序：先 hub（~10 行 + 1 条用例）→ 再插件（~230 行 + 4 条门禁）→ 最后真机验证一次开机（重启或 `systemctl --user start pi-hub-boot.service`）。

## 6. 门禁（实现时照抄，全部可机检）

hub：
- H1 `open({boot:true})` ⇒ stub `createSession` 收到 `opts.boot===true`；`open({cwd})` ⇒ `undefined`；`admin.mjs` 内 boot 相关新增 0。
- H2 `grep -c PI_HUB_BOOT src/pi-session.mjs` = 1 且同行含 `boot`；`! grep -rq PI_HUB_BOOT src/boot.mjs src/admin.mjs src/registry.mjs`。
- H3 `git diff --numstat src/boot.mjs` 为空 + `node test/boot.mjs` 仍 43 PASS + `POST /v1/sessions {cwd,boot:true}` 回 201 且 `body.boot===true`。

插件：
- G1（阴性控制）`PI_HUB_BOOT=1` + 空/无 INBOX + 无 pointers ⇒ `woken().length===0`，审计只有 `skip reason=empty-inbox|no-brief`。
- G2（越权）只设 `PI_HUB=1` 不设 `PI_HUB_BOOT` ⇒ INBOX 存在也 `woken()===0`，审计只有 `no-boot-flag`。
- G3（单次消费）同状态根连开两次 ⇒ 注入 1 次、项目内 INBOX 已不在、state 目录 1 份、第二次 `skip reason=no-brief`。
- G4（认领优先 + 结构不破）stub `sendUserMessage` 同步抛 ⇒ INBOX 回原位、consumed 空；`npm test` 结构用例绿 + `node pi-mailbox/bin/contract-check.mjs` C8 绿；`units/boot/` 内无 `writeFileSync`。
