# L1 · 信箱寻址（可寻址身份）— 设计草案

状态：**草案（只读调查产出，未改任何代码）** · 2026-12-11
lane 边界（PLAN §3）：`pi-mailbox/bin/mailbox-send`、`src/contract.mjs`、`src/delivery.ts`、`contract.md`、`test/*`
**边界勘误（本草案新增）**：`labels` 的写方在 `pi-mailbox/index.ts:124-152`（`writePresence()`），PLAN 的 L1 文件清单里没有它。
不扩边界就只有读的半边 —— 建议 L1 纳入 `index.ts` 的 `writePresence`/`drain` 两个函数，或拆 L1b。

---

## 0. 一句话结论

事故不是"投错了 pid"，而是**"目录被当成人"**：`-C <repo>` 的语义是"cwd 落在这个目录下的所有会话"，而歧义门（`bin/mailbox-send:388`）算的是**自投过滤之后**的目标数（`:371` 先过滤，`:388` 再判），
所以 `{自己, 新会话}` → 跳过自己 → 剩 1 个 → 门不触发 → 投给 2.5 分钟前才起的无关会话。
修法必须三层同时上：**（1）发送侧把"目录"降级为"范围"，范围命中 >1 就拒绝；（2）写方给每条件盖收件实例指纹（`toSessionId`/`toPid`），读方校验；（3）给会话一个稳定可寻址的名字（`labels`），取代拿 cwd 当通道。**

---

## 1. 现状清单（file:line，全部实测）

### 1.1 `mailbox-send` 的目标集合

| 位置 | 事实 |
|---|---|
| `bin/mailbox-send:74-169` `parse()` | opts 只有 `mode/all/dir/pid/includeBoot/includeSelf/dry/json/stale/from/deliver/id/attachments`；**没有任何身份/标签概念** |
| `:108` | `--all/-a` 置 `all=true`（默认就是 true） |
| `:112-116` | `-C/--dir` 置 `dir` 且 `all=false`（所以 `-C` 是"范围"，不是"广播"） |
| `:117-124` | `--pid` 置 `pid` 且 `all=false`；非整数 ⇒ exit 2 |
| `:107` `:109` | `--include-boot` / `--include-self` 两个绕过开关 |
| `:172-215` `aliveEntries()` | 读 `presence/`，死 pid 的残留文件直接删；心跳 > `--stale`（默认 90s，`:51`）丢弃；**同 pid 只留心跳最新那份**（`:207-210`） |
| `:275-285` `matches()` | 优先级：`pid` 全等（**绕过 boot 过滤**）→ `!includeBoot && entry.boot` ⇒ false → `dir` 走 `realpath` 前缀匹配 → 否则 true |
| `:287-312` `deliver()` | `writeMessage({pid,text,from,id,deliverAs,attachments,root})`，成功打印 `file=` 回执 |
| `:334-403` `main()` | `targets = entries.filter(matches).sort(pid)`（`:356`） |

### 1.2 自投判定

- `bin/mailbox-send:258-265` `owningPiPid()`：从 `process.pid` 沿 `/proc/<pid>/stat` 的 ppid 链上溯（最多 64 跳，`:258`），第一个 `comm == "pi"` 的祖先即"本会话"；终端里手跑返回 `null`。
  辅助函数 `comm()` `:227`、`ppidOf()` `:236`、`alive()` `:217`（EPERM 算活）。
- 三道闸：`--pid` 指自己 ⇒ exit 3（`:361-367`）；广播面默认跳过自己并写 stderr（`:368-374` 的 `skippedSelf`）；全部被跳过 ⇒ exit 3（`:375-382`）。

### 1.3 歧义门（**本次事故点**）

```js
// bin/mailbox-send:383-397
if (opts.dir && opts.pid == null && !opts.all && targets.length > 1) { … exit 3 }
```
`targets` 在 `:371` 已被 `skippedSelf` 过滤 ⇒ **判据是"跳过我之后还剩几个"，而不是"这个目录里有几个会话"**。
事故形态 `{2248892(自己), 2492811(新)}` → 过滤后 `length === 1` → 门不触发。

### 1.4 presence 字段（写方 `index.ts:124-152`，表在 `contract.md:39-83`）

`pid` `:130` · `contractVersion` `:132` · `sessionId` `:133`（**已经有，只是没人用**）· `sessionFile` `:134` · `cwd` `:135` · `name` `:136` · `mode` `:137` · `boot` `:139-144` · `bootSession` `:146` · `tmux` `:147` · `busy` `:148` · `delivered` `:149` · `startedAt` `:150` · `heartbeatAt` `:151`。
代码必填集只有 `pid/cwd/heartbeatAt`（`src/presence.mjs:PRESENCE_REQUIRED`，`contract.md:70-73` 明确"其余缺失按未知处理，不得丢弃整条名册"）。
**无** `label` / `role` / `labels`。
小 bug（顺手记）：`bin/mailbox-send:393` 打印 `e.status`，presence 从来不写 `status` ⇒ 歧义门列候选时这一列恒为 `?`；`printList`（`:325-330`）则用 `busy` 判忙闲。

### 1.5 inbox 分箱与认领

- 分箱：`inbox/<pid>/`（`index.ts:219-220`），同 pid 的 `/new` 新实例**共用同一个收件箱目录**。
- 轮询：`POLL_MS = 4000`（`index.ts:79`），心跳 `HEARTBEAT_MS = 15000`（`:80`）。
- 认领：`src/delivery.ts:386-388` `x.json` → 改名 `x.json.<pid>.delivering`（原子 rename 即认领），失败就 `continue`（`:389`）。
- 认领后判序：过期（`isExpired`）→ 换会话交接件（`isHandoffFromBeforeReplacement`）→ 空正文丢弃 → 幂等台账（`duplicateReasonOf`，`id` 24h / `pi-auto:dedupeKey:sha12` 10 分钟，`:172-179`）→ 同批同 `id` 先 hold（`:475-496`）→ `planDelivery()`（`:108-161`）→ 投递成功才 `commitDelivered()` 删件+记台账（`:498-536`）。
- 异步 reject 走死信 `.rejected`（`:327-336`），不放回。

### 1.6 gc 的 legacy 扣件

| 位置 | 事实 |
|---|---|
| `src/gc.ts:242-276` `dropStaleHandoffs()` | 只在 `session_start` 且 `reason ∈ {new,fork}`（`SESSION_REPLACEMENT_REASONS`，`:56`）时跑，只扣 `from === "pi-auto" && kind === "handoff"`，改名 `.stale` |
| `src/gc.ts:288-294` `isHandoffFromBeforeReplacement()` | 内容级守卫：`ts < replacedAt` 同样只对 `pi-auto`+`handoff` |
| `src/gc.ts:104-127` | `.delivering` 超时放回：认领 pid 已死或年龄 > 3×stale 才放回；旧格式无 pid 段按 `DELIVERING_STALE_MS`（10 分钟） |
| `src/gc.ts:130` | 证据文件保留 7 天，正则 `\.(bad|expired|dropped|stale|rejected)$`（**新后缀必须加进这里，否则永不清理**） |

⇒ **"同 pid 换实例"这条路径目前只保护 pi-auto 的交接件**；`mailbox-send` / 微信 / 任何外部脚本写的件，`/new` 之后照投给新实例（`expiresAt` 是唯一闸，而 `mailbox-send` 从不写它）。

### 1.7 `contract.md` 写方清单与幂等口径

- §4 写方清单（`contract.md:181-189`）：`mailbox-send`（Node）+ 已退役的历史复用方 + 外部脚本；唯一写 presence 的是 `index.ts`。
- 幂等（`contract.md:157-170` §2 语义 9；实现 `src/delivery.ts:172-260`）：`id` 24h 台账、`pi-auto:<dedupeKey>:<sha12(text)>` 10 分钟、各 1000 条环形；台账 `<root>/state/delivered-ids.json`，写不进去只记 `error.log` 不阻断。
- 版本策略（`contract.md:191-200` §5）：**加字段 = 兼容变更，`contractVersion` 不变**；改名/改语义 = 升版本。⇒ 本草案全部是加字段，`contractVersion` 保持 `1`。
- 契约门 `bin/contract-check.mjs:938-960` C20 只校验"代码必填集 ⊆ doc 的 ✅ 行"，新增**可选**字段不会红；但新增 ✅ 行会被要求"代码必填集里有它"。

---

## 2. 事故复盘（用现成证据，不重新调查）

- 收件证据：`~/.pi/agent/mailbox/logs/delivered.log:401`（`ts 2026-12-11T04:08:06.249Z`、收件 `pid 2492811`、`claimedPid 2492811`、`sha12 63fca00686ce`）。
- 名册：`presence/2492811.json` `startedAt 2026-12-11T04:05:34.189Z`（比发件早 ~2.5 分钟）、`sessionId 01a26347-19da-764f-8eeb-7ed5838a7b0e`、`cwd /home/xuqianhui/pi-plugins`、`boot false`、`mode tui`；`presence/2248892.json` `startedAt 03:59:40.102Z`、`mode rpc`。
- 收件会话自己的状态 `~/.pi/agent/state/auto/session-2492811.json`：`startedAt 04:05:34.185Z`（与 presence 的 `startedAt` 同源，互为佐证）。
- 链条：`-C /home/xuqianhui/pi-plugins` → `matches()` 前缀命中 2 个（都是 `cwd` 全等）→ `owningPiPid()` 认出 2248892 是"我" → 跳过 → `targets.length === 1` → 歧义门不触发 → 投给 2492811。
- **两道闸各自失效的原因**：自投闸只判"是不是我"，不判"剩下那个是不是我要找的人"；歧义门判的是"剩下几个"，而它的注释（`:384-397`）假设"多会话 ⇒ 门会看到多个"，这个假设在"其中一个是自己"时破了。

---

## 3. 三种"可寻址身份"候选

### a) 只按 `sessionId` 投（写方显式给，读方校验 `presence.sessionId == 自己`）

- 优点：**唯一无歧义**（UUID 级），`presence.sessionId` 已经在写（`index.ts:133`），读侧比对一个字符串即可；`/new` 换实例天然被区分。
- 缺点：**没法人用**。UUID 每次 `/new` 都变，调用方必须先 `--list --json` 拿 id 再发（鸡生蛋：你想发给"hub"，得先知道它的 UUID）；脚本/hub 通报场景每次都要现查，且查完到发之间还可能换实例。
- 结论：**作为"钉住实例"的机制（必须做），不作为主寻址面（不做）**。

### b) 项目/lane 标签（presence 带 `labels[]`；来源 `.pi/mailbox-target` 或 env；发送 `--to <label>`）

- 优点：跨 `/new` 稳定、人可读可写、与"我是在这个 lane / 这个仓里发的"这一真实心智一致；同名多会话时**仍然是歧义**，正好复用"命中 >1 就拒绝"的规则（拒绝猜测，不退化）。
- 缺点：自declared ⇒ 可能撞名（两个 reviewer 都标 `role:reviewer`）或漏标（老进程没标签）；标签存在仓内文件里可能被误提交、泄露 lane 命名。
- 结论：**推荐作为主寻址面**。

### c) role 标签（hub/plugin/reviewer）

- 优点：跨仓、跨 cwd 的粗粒度面；hub ↔ plugin 这种"我知道对面是什么角色"的场景最贴切，且天然是 boot 会话唯一能挂的名字（`bootSession` 只能表达"哪个 boot"）。
- 缺点：**天然一对多**（多个 reviewer）⇒ 永远需要"命中多个就拒"的兜底；单靠 role 无法表达"这个 lane 的那个 reviewer"。
- 结论：**作为 label 的一个命名空间（`role:reviewer`），不单独做字段**。这样 a/b/c 收敛成一个 presence 字段 + 一个 `--to`。

### 推荐：`labels[]` 命名空间化，`sessionId` 只做实例钉

- presence 新增 `labels?: string[]`（≤4 条，每条 `<ns>:<value>`，`ns ∈ {repo, lane, role, boot}` 但**不强制枚举**，未知 ns 照样匹配；规范化小写、`^[a-z][a-z0-9-]{0,15}:[a-z0-9][a-z0-9._-]{0,47}$`）。
- 取值优先级：`PI_MAILBOX_LABELS`（逗号分隔，启动器/hub 注入，**覆盖**文件）> `<cwd>/.pi/mailbox-target`（一行一条，`#` 注释，项目默认）。
- 发送面：`--to lane:L1`（可重复/逗号）、`--to-role reviewer`（= `--to role:reviewer` 的糖）、`--session-id <sid>`（精确钉）、`--pid`（既有）。
- **`-C` 降级为"范围"**：它永远不单独决定收件人，只是过滤条件。

---

## 4. 三种情况的判定（现状 vs 推荐）

| 情况 | 现状判定 | 推荐判定 |
|---|---|---|
| **同一 cwd 多会话** | 自投过滤**之后**剩 >1 才拒；剩 1 就投（事故根因） | 自投过滤**之前**计数：该目录下可投会话 >1 ⇒ exit 3，列出每个候选的 `pid / sessionId / labels / startedAt / mode`，并给下一步（`--pid` / `--session-id` / `--to` / `--all`）。`--all` 才广播（跳过自己的既有行为不变）。**"剩 1 个"永远不作为投递依据** |
| **`/new` 同 pid 换实例** | pid 不变、收件箱目录不变，旧件照投；只有 legacy `pi-auto`+`handoff` 被 `.stale` 扣掉 | 写方按发件时刻的 presence 盖 `toSessionId` + `toPid`；读方 `wrongRecipientReason()` 比对**当前** `sessionId`，不等 ⇒ 改名 `.wrong-recipient` + `dropped.log reason:"wrong-instance"`。`--session-id` 是显式严格模式（写方直接拒绝"不存在"的 sid）。**与 `replacedAt` 无关**：判据是实例身份，不是时间 |
| **boot 会话** | `presence.boot/bootSession` 有，但广播面默认跳过；`--pid` 能绕过；**没有名字可寻址**（`hub-boot` 只是固定值，发送侧不认识） | 默认跳过不变（广播面）。新增两条显式通道：`--to boot:hub-boot`（启动器把 `bootSession` 注入成 `boot:<id>` 标签）或 `--to-role hub`；`--pid/--session-id` 仍绕过 boot 过滤（显式单目标 = 有意）。boot 会话的 labels 不依赖 cwd 文件（它可能跑在任意 cwd），**只认 env** |

补充口径：
- `--to` / `--to-role` 命中 **0** ⇒ exit 3，stderr 列出当前所有可用 labels（`mailbox-send --list --json | jq '.[].labels'` 提示）。
- `--to` 命中 **>1** ⇒ exit 3，列候选，**一条不投**（与 `-C` 同一条规则，代码同一条分支）。
- 两个窄选择器同时给（`--pid` + `--session-id`、`--to` + `--pid` …）⇒ exit 2 用法错（不再"窄者胜"的隐式规则；`-C` 可以与任一窄选择器组合，作交集过滤）。
- 歧义拒绝的 stderr 统一前缀 `[ambiguous]`，退出码仍是 3（与"没有匹配会话"同码，但前缀可区分；**不新增退出码**，避免动 `contract.md` 之外的调用方逻辑）。

---

## 5. 推荐接口签名

### 5.1 CLI（`bin/mailbox-send`）

```
# 目标选择（互斥组一：身份；互斥组二：范围；两组可组合）
--session-id <sid>          # 精确：presence.sessionId 全等（UUID）
--pid <pid>                 # 精确：进程 pid（既有）
--to <label>[,…]            # 标签：presence.labels 任一命中（可重复；命中须恰 1 个会话）
--to-role <role>            # 糖：等价 --to role:<role>
-C, --dir <dir>             # 范围：cwd 前缀匹配（不再是"目标决定器"）
--all, -a                   # 范围：显式广播
--include-boot              # 范围面才需要（既有）
--include-self              # 既有
--pin / --no-pin            # 默认 --pin：写 toPid/toSessionId；--no-pin 退回旧写方形态（逃生口）
--list [--json]             # 既有；json 里每行新增 labels/sessionId/startedAt（原样透出 presence，不删除既有字段）
```
未给任何选择器（既没 `--pid/--session-id/--to/--to-role` 也没 `-C`）= 今日的 `--all`（**保持向后兼容**；但 `--all` 语义不变：广播、跳过自己）。

### 5.2 presence 新字段（`contract.md` §1，全部可选，`contractVersion` 不变）

| 字段 | 类型 | 说明 |
|---|---|---|
| `labels` | `string[]`（≤4，`<ns>:<value>`，≤64 字符/条） | 可寻址名字；缺 = 只能按 pid/sessionId/cwd 找它 |
| `labelSource` | `"env" \| "file" \| "none"` | 排障用：标签从哪来（可选） |

`labels` 来源（写方 `index.ts:writePresence()` 现算）：
1. `PI_MAILBOX_LABELS`（逗号分隔）——**整体覆盖**下列来源，不合并（确定性优先）；
2. `<cwd>/.pi/mailbox-target`（一行一条，`#` 注释、空行忽略、`~` 不展开）；
3. 都没有 ⇒ `[]`（不写字段）。
非法条目**逐条丢弃**并记一行 `logs/error.log`（`where:"labels"`），不阻断写名册。

### 5.3 inbox 新字段（`contract.md` §2，全部可选）

| 字段 | 类型 | 说明 |
|---|---|---|
| `toPid` | number | 写方解析出的目标 pid（防御：文件落错目录时读方也能看出来） |
| `toSessionId` | string | **实例钉**：写方发件时刻目标 presence 里的 `sessionId` |
| `toLabel` | string | 写方用的寻址标签（仅 `--to/--to-role` 时写；`--pid/--session-id/-C` 不写） |

`writeMessage()`（`src/contract.mjs:106-129`）签名扩展为可选入参：`{ toPid?, toSessionId?, toLabel? }`，其余不变；空白/超长按"没写"处理（与 `id` 同口径）。

### 5.4 读侧校验函数（`src/delivery.ts`）

```ts
export type InstanceIdentity = {
  pid: number;
  sessionId?: string | null;
  labels?: string[] | null;
};

export const WRONG_RECIPIENT_REASONS = ["wrong-pid", "wrong-instance", "not-for-me"] as const;
export type WrongRecipientReason = (typeof WRONG_RECIPIENT_REASONS)[number];

/**
 * 这条件到底是不是给"本会话实例"的。
 * undefined = 投（缺字段按旧行为，fail-open）；否则 = 扣件原因。
 * 判序：toPid → toSessionId → toLabel（第一个不匹配即返回；后面的字段不再看）。
 */
export function wrongRecipientReason(
  message: InboxMessage,
  self: InstanceIdentity,
): WrongRecipientReason | undefined;
```

规则：

1. `toPid` 存在且 `!== self.pid` ⇒ `"wrong-pid"`。
2. `toSessionId` 存在且 `self.sessionId` 存在且不等 ⇒ `"wrong-instance"`；`toSessionId` 存在但 `self.sessionId` 缺失（老插件/名册没写）⇒ **fail-open 投**，记一行 `logs/notes`。
3. `toLabel` 存在且 `self.labels` 非空且不包含它 ⇒ `"not-for-me"`；`self.labels` 为空 ⇒ fail-open 投 + 记一行。
4. 三个字段都缺 ⇒ `undefined`（旧写方，零回归）。

`DrainDeps` 加可选 `self?: InstanceIdentity`（缺 = 不校验，给单元测试与老调用方留口）；`index.ts:drain()` 每次现取（`ctx.sessionManager.getSessionId()` 等），**不能在 `session_start` 缓存**（`/new` 后 ctx 会换）。

挂载点：`drainInbox()` 解析成功之后、`isExpired()` 之前（**比过期更早**：不是给本实例的件，谈过期没有意义）。扣件动作 = 改名 `x.json.wrong-recipient`（先 `replace(/\.\d+\.delivering$/, "")` 还原名）+ `logs/dropped.log` 一行 `reason` + `toPid/toSessionId/toLabel/sha12`。
新证据后缀必须加进 `src/gc.ts:130` 的正则与 `contract.md` §6。

### 5.5 向后兼容矩阵

| 写方 | 读方 | 行为 |
|---|---|---|
| 旧（无 `to*`） | 旧 | 与今天完全一致 |
| 旧（无 `to*`） | 新 | `wrongRecipientReason()` 返回 `undefined` ⇒ 照投（**零回归**） |
| 新（有 `to*`） | 旧 | 旧读方忽略未知字段（`delivery.ts` 只取认识的键）⇒ 照投（退化为今天的行为，不丢件） |
| 新 | 新 | 实例校验生效（唯一有行为变化的组合） |
| 旧 presence（无 `sessionId`/`labels`） | 新 `--to` | 命中 0 ⇒ exit 3（响亮失败，不猜） |

⇒ **滚动升级顺序自由**；只有"新写+新读"才启用新判据。

---

## 6. 判据（可直接写成 `node:test` 的用例清单）

两个测试文件，夹具风格照抄现有的 `test/send-dir-ambiguity.test.mjs`（CLI：`spawnSync` + `PI_MAILBOX_DIR` 临时根）与 `test/duplicate-id.test.mjs`（读侧：`import("../index.ts?t=…")` + 假宿主 + `boot()`）。

### 6.1 `pi-mailbox/test/addressing-label.test.mjs`（发送侧，12 例）

| # | 用例 | 断言 |
|---|---|---|
| T1 | **阴性控制 a（事故形态）**：自己 `pid=SELF` + 新会话 `NEW`（`startedAt` 晚于发件时刻，`cwd` 同一目录），跑 `mailbox-send -C <dir> "通报"` | `exit 3`；`inbox/NEW` 为空；`inbox/SELF` 为空；stderr 同时含 `SELF`、`NEW`、`--session-id` |
| T2 | **阴性控制 a 的变体**：同上但 `NEW` 的 `startedAt` 更晚、心跳更新，确保"跳过自己后只剩 1 个" | 仍 `exit 3`（← 直接钉住事故根因：判据是过滤前计数） |
| T3 | `-C <dir> --all` | `NEW` 1 份、`SELF` 0 份；exit 0 |
| T4 | `--to lane:L1`（唯一命中，presence 带 `labels:["lane:L1"]`） | exit 0；payload 有 `toPid===NEW`、`toSessionId===presence.NEW.sessionId`、`toLabel==="lane:L1"` |
| T5 | `--to lane:L9`（命中 0） | exit 3；stderr 列出可用 labels 或提示 `--list --json`；一条不投 |
| T6 | `--to lane:L1` 命中两个会话（同 label） | exit 3；列两个 pid；一条不投 |
| T7 | `--pid X --session-id Y` 同时给 | exit 2（用法错），不投 |
| T8 | `--session-id <存在的>` / `--session-id <不存在>` | 前者 exit 0 且 `toSessionId` 钉对；后者 exit 3 |
| T9 | `--pid <boot 会话>`；`--all` vs `--all --include-boot` | 前者投；后者 boot 会话 0 份/1 份 |
| T10 | `--no-pin` | payload **无** `toPid/toSessionId`（旧写方形，读侧必须照投） |
| T11 | 旧 presence（无 `sessionId`/`labels`）+ `--all` | 与今日行为逐字一致（基线回归） |
| T12 | `-C <空目录>` | exit 3（"没有匹配会话"路径不被新逻辑破坏） |

### 6.2 `pi-mailbox/test/recipient-instance.test.mjs`（读侧，11 例）

| # | 用例 | 断言 |
|---|---|---|
| R1 | **阴性控制 a（读侧）**：收件箱一件 `toSessionId:"B"`，本会话 `sessionId:"A"` | `sent.length===0`；文件改名 `.wrong-recipient`；`dropped.log` `reason==="wrong-instance"` |
| R2 | `toSessionId:"A"` | `sent.length===1` |
| R3 | 无任何 `to*`（旧写方） | `sent.length===1`（fail-open） |
| R4 | `toPid` ≠ 本 pid（手动塞错目录） | 不投；`wrong-pid` |
| R5 | `toLabel:"lane:L1"`，本会话 `labels:["lane:L2"]` / `["lane:L1"]` | 前者不投 `not-for-me`；后者投 |
| R6 | **阴性控制 b（显式目标必须收到 + `--id` 重投只投一次）**：CLI `--pid NEW --id req-1` 连投两次，再 drain | 盘上 2 个文件；`sent.length===1`；第二份 `.dropped` `duplicate-id`；`delivered.log` 只有一行 `id=req-1` |
| R7 | `/new` 换实例：先 drain（A）→ `session_start{reason:"new"}`（B）→ 塞 `toSessionId:"A"` 件 | 不投 `.wrong-recipient`；再塞 `toSessionId:"B"` ⇒ 投 |
| R8 | `PI_MAILBOX_INSTANCE_GUARD=0` + R1 的件 | 照投（运行期 kill switch 生效） |
| R9 | 把 `.wrong-recipient` 的 mtime 拨到 8 天前，跑 `collectInboxGarbage()` | 文件被删（`gc.ts:130` 正则已含新后缀） |
| R10 | presence 缺 `labels` / 多一个未知字段 | `selfCheckMailbox()` 仍 `ok===true`、`problems.length===0` |
| R11 | `mailbox-send --list --json` | 每行含 `labels`/`sessionId`/`startedAt`，且既有 `self` 派生字段不变 |

合计 **23 例**，其中 **阴性控制 a**（T1/T2 + R1）与 **阴性控制 b**（R6）各成一组。
回归护栏：`node --test pi-mailbox/test/*.test.mjs` 现有 10 个文件必须逐条仍绿（T11 是它们的代表断言）；`node pi-mailbox/bin/contract-check.mjs` 的 C20 只认 ✅ 行，新字段按"可选"写进表即可，但 `--update-snapshot` 类检查（C21）不受影响。

---

## 7. 迁移与回滚

**M0 文档先行**（不动行为）：`contract.md` §1 加 `labels`/`labelSource` 行、§2 加 `toPid/toSessionId/toLabel` 行、§6 加 `dropped.log` 新 reason（`wrong-pid`/`wrong-instance`/`not-for-me`）与新后缀、§7 记一条变更（版本仍 1）。

**M1 读侧先行**（可独立上线、可独立回滚）：`src/delivery.ts` 加 `wrongRecipientReason()` + `DrainDeps.self`；`index.ts:drain()` 传 `self`；`src/gc.ts:130` 加后缀；`contract.mjs` 的 `writeMessage()` 加三个可选参数（不发不收也不影响旧行为）。
回滚：环境变量 `PI_MAILBOX_INSTANCE_GUARD=0` 一行关掉校验（不需要退版本）；`.wrong-recipient` 文件保留 7 天，可人工 `mv` 回去重投。

**M2 写侧**：`bin/mailbox-send` 加选择器与 `--pin/--no-pin`，**硬化 `-C` 计数**（改 `:356-397` 的顺序：先算 `eligible = entries.filter(matches)`，用 `eligible.length > 1` 判歧义，再做自投过滤）。这是**行为变更**：现有"`-C` 打给同目录唯一别的会话"的脚本会开始 exit 3，必须在 CHANGELOG 标粗，并同步改本仓/hub 侧调用（`pi-plugins` 通报、`pi-hub` 通报）为 `--to` 或 `--pid`。
回滚：换回旧 `bin/mailbox-send` 即可；旧 bin 写的件无 `to*`，新读方 fail-open 照投 —— **两侧回滚互不牵连**。

**M3 标签落位**：`index.ts:writePresence()` 读 env/文件；仓内加 `.pi/mailbox-target`（内容如 `repo:pi-plugins`），lane 由启动器 `PI_MAILBOX_LABELS=lane:L1,repo:pi-plugins` 覆盖。boot 会话只认 env（启动器已有 `PI_HUB_BOOT`，顺手注入 `PI_MAILBOX_LABELS=boot:hub-boot,role:hub`）。
回滚：删文件/停 env ⇒ `labels:[]` ⇒ `--to` 命中 0 ⇒ exit 3（响亮，不静默误投）。

**M4 文档收口**（L4）：`contract.md` §4 写方清单加一行"hub 启动器（env 注入 labels，不写信箱）"；README/`--help` 更新；`AGENTS.md` 的投递示例从 `-C` 改成 `--to`。

**总回滚路径**：任意阶段都能"先关 `PI_MAILBOX_INSTANCE_GUARD`，再退 `mailbox-send`，最后删 `labels` 写入"三步回到今天的行为，且**全程不丢件**（最坏退化为今天的误投，而不是消息消失）。

---

## 8. 风险与未决

1. **`wrong-instance` 是有意丢件**：`/new` 之后旧件不再投给新实例。必须 `ui.notify` 一次（复用 `onRejected` 的通道）否则用户以为"发出去了"。证据保留 7 天兜底。
2. **硬化的 `-C` 会打破现存调用**（exit 3 取代投递）。需要在 M2 前先 `rg "mailbox-send .*-C"` 扫全机脚本，逐个改成 `--to`/`--pid`；否则是"修一个事故、造三个报警"。
3. **标签自declared**：两个会话同 label 就退化成"拒绝"，不是"投对"；这是设计选择（拒绝猜测），但要写进 `--help`，否则会被当成 bug。
4. **旧进程的 presence 没有 `sessionId`**（老插件版本运行中）：pin 只能空，校验 fail-open ⇒ 该窗口内实例钉不生效（`/new` 仍可能误投）。这是滚动升级期的已知残留。
5. **`.pi/mailbox-target` 在仓内**：可能被提交（lane 命名泄露）或被 `git clean` 删掉。备选：放 `~/.pi/agent/mailbox/labels/<sha12(realpath cwd)>.json`（仓外、可跨 checkout 复用），但跨机/跨用户在 CI 里就没了。草案倾向仓内文件 + 建议 `.gitignore` 例外（`!.pi/mailbox-target`），实施时定。
6. **`toLabel` 只记第一个寻址标签**（`--to` 可给多个）：读侧只校验"是否包含"，不保证"唯一"。多标签 OR 语义要在 `--help` 里写清（命中多个会话 = 歧义拒绝）。
7. **L1 边界不含 `pi-mailbox/index.ts`**（见文件头勘误）：不扩边界，`labels` 只能读不能写。
8. **未读全 `bin/contract-check.mjs`（57KB）**：C20 只查 ✅ 行，但其它 C 项是否对拍 presence 字段集**未逐项验证**；实施时先跑一遍 `node pi-mailbox/bin/contract-check.mjs` 拿基线。

---

## 9. 引用（只列真正用到的）

- `pi-mailbox/bin/mailbox-send:74-169`（parse）、`:172-215`（aliveEntries）、`:258-265`（owningPiPid）、`:275-285`（matches）、`:287-312`（deliver）、`:356-397`（targets/自投/歧义门）
- `pi-mailbox/index.ts:79-80`（POLL/HEARTBEAT）、`:124-152`（writePresence 字段）、`:190-244`（session_start/replacedAt/inboxDir）
- `pi-mailbox/src/delivery.ts:108-161`（planDelivery）、`:343-388`（drainInbox 认领）、`:172-179`（台账 TTL）、`:475-536`（hold/commit）
- `pi-mailbox/src/gc.ts:31`（保留期）、`:56`（换会话 reason 集）、`:104-130`（放回/证据后缀）、`:242-294`（legacy 扣件）
- `pi-mailbox/src/contract.mjs:106-129`（writeMessage）、`:150-200`（selfCheckMailbox）
- `pi-mailbox/contract.md:39-83`（presence 表）、`:85-170`（inbox 语义）、`:181-200`（写方清单/版本策略）
- 夹具范式：`pi-mailbox/test/send-dir-ambiguity.test.mjs`、`test/duplicate-id.test.mjs`、`test/self-send.test.mjs`
- 现场：`~/.pi/agent/mailbox/logs/delivered.log:401`、`~/.pi/agent/mailbox/presence/{2248892,2492811}.json`、`~/.pi/agent/state/auto/session-2492811.json`
