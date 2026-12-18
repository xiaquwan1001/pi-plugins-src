# SUMMARY（2026-12-07）：网关删 mailbox 投递 + pi-mailbox 名册卫生

## 结论数字

| 项 | 数 |
|---|---|
| 运行时写信箱的包（改动前 → 后） | 4（pi-mailbox 本体 + session-follow + session-lock + wechat-gateway）→ **3** |
| 网关 mailbox 投递代码 | `src/mailbox.ts` 134 行整文件删除，`deliver.ts` 净减 40 行 |
| 网关测试 | 84 条（原 91 条）：mailbox 模式用例删除/改写，pass 83 / skip 1（原有）/ fail 0 |
| pi-mailbox 测试 | 51 条（新增 2 条名册卫生），pass 50 / skip 1（原有）/ fail 0 |
| 本机名册实跑 | `presence/` **138 → 8**（删 130 份死 pid 文件，与实测 8 个活 pid 一致） |
| 门禁 | `gate.sh` pass=16 fail=0（A 9 条静态 + S 7 条自测） |
| 契约对拍 | `pi-mailbox/bin/contract-check.mjs` pass=18 fail=0（C1 仍要求 wechat 的根口径与本仓同式） |

## 改了什么（文件级）

**pi-wechat-gateway 0.4.1 → 0.5.0**

- 删 `src/mailbox.ts`（`deliverInbox`/`writePending`/`drainPending`/`findPidForSlug`）。
- 新增 `src/presence.ts`：只留 `listPresence`，只服务 `status.online` 与 `wechat_send pid=`。
- `src/deliver.ts`：`deliverInbound()` 只落 `stateDir/inbox-queue`；删 `deliveryModeOf` / `drainDelivered`。
- `src/config.ts`：去 `delivery` / `mailboxDir` / `inboxTtlMs`；`presenceDir` 从 `mailboxRoot()` 派生；
  新增 `retiredDeliveryNotice()`（`queue` 静默，别的值 stderr 提示）。
- `src/status.ts`：`delivery:{mode,queue}` → `inbound:{queue,legacyPending}`。
- `src/gateway.ts`：心跳不再写 `delivery` / `pendingDelivered`，主循环不再补投。
- `systemd/pi-wechat-gateway.service`：删 `Environment=PI_WECHAT_DELIVER=queue`。
- 测试：`config`（模式已退役 + 提示语义）、`deliver`（只剩队列）、`gateway`（连发不覆盖/引用路由不看在线/presence 新鲜度）、
  `mcp`+`ops`+`npm-install`（status 载荷）、`state-mode`（删 mailbox 权限用例）。

**pi-mailbox 0.6.1 → 0.6.2**

- `src/gc.ts`：`collectPresenceGarbage()`（死 pid + 5min 宽限期；活 pid/自己永不删）+ `maybeCollectPresenceGarbage()`（60s 节流）。
- `src/delivery.ts`：`drainInbox()` 每轮调用节流版清扫。
- `index.ts`：导出新函数与两个常量；`contract.md`/`README` 同步「唯一清扫方」口径。
- 测试：`test/presence.test.mjs` +2（清扫判据、节流/force）。

**元数据**：`registry.tsv` 两行（版本 + 概述）、`pi-plugins refresh`（README/sessions.md 无漂移）、两包 CHANGELOG。

## 判据自证（门禁会红吗）

同一批正则在**改动前**的文件上必须命中，才说明它不是空转：

| 判据 | 对旧代码的命中 |
|---|---|
| A1 `deliverInbox\|writePending\|drainPending\|findPidForSlug` | `git show HEAD:…/src/mailbox.ts` → **6** 处命中（现已 0） |
| A4 `PI_WECHAT_DELIVER`（systemd 模板） | 旧模板 → **1** 处命中（现已 0） |
| A5 `maybeCollectPresenceGarbage` | 旧 `gc.ts` → **0**（新增后才能命中） |
| S:presence-gc 阴性对照 | 同一夹具里死件必删、新鲜死件/自己/活 pid 必留（`presence-gc-selftest.mjs`） |

## 未做（与 PLAN 一致）

- `pi-session-follow` / `pi-session-lock` 的跟随转输保持走信箱：目标是别人的 TUI 进程，pi 没有跨进程 fd
  （原生跨进程注入只有 RPC 模式的 stdin，且只有自己 spawn 的子进程能写）。
- `bin/mailbox-send` 保留（跨天 systemd timer / 外部脚本唯一通道）。
- `inbox/<pid>/` 空目录积压（实测 1611 个、0 个超 1 天）：保留期 1 天，稳态 ≈ 每日 pi 进程数 × 1 天。
  若要再降，可在 `session_shutdown` 里删自己那份空目录（3 行，风险低），本批未做。

## 部署提醒

已装的 `~/.config/systemd/user/pi-wechat-gateway.service` 里还留着 `Environment=PI_WECHAT_DELIVER=queue`：
新代码下 `queue` 静默无感，无需改；下次 `pi-wechat-gateway install` 会用新模板重渲染。
`~/.pi/agent/mcp.json` 里的同名 env 同理。
