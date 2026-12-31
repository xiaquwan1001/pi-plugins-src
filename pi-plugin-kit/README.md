# pi-plugin-kit

pi 插件共用的叶子工具：`agentDir` / `homeDir` / `expandHome` / `canonPath` / `readJson` / `fileMtimeMs` / `fileFingerprint` / `createFingerprintCache` / `writeJsonAtomic` / `writeFileAtomic` /
`DEFAULT_LOG_MAX_BYTES` / `rotateLog` / `rotateLogUnique` / `appendAuditLine` / `procStart` / `pidAlive` / `procPpid` / `procComm` / `procCmdline` / `procAncestors` /
`acquireFileLock` / `releaseFileLock` / `reclaimFileLock` / `withFileLock` / `shellQuote` / `once` /
`every` / `cancel` / `unref` / `guard` / `parseAfter` / `parseDurationMs` / `localDate`，外加批处理纯函数
`mergeBatch`、消息来源标签 `notifyTag`、进程身份/投递口径四件套 `inChildProcess` / `bootMarker` /
`sessionIdentity` / `deliverAsOf`，以及 settle 派发仲裁 `claimSettleDispatch`（定位见下）。

- **零宿主依赖**：不 import `@earendil-works/pi-coding-agent`，standalone bin 里也能用。
- **零模块级状态**：没有模块级缓存/单例；`agentDir()` / `inChildProcess()` 这些每次按 `env` 现算（可传 env，便于测试）。
  `createFingerprintCache()` 是工厂：缓存状态全在它返回的实例里，本包自身不持有任何模块级缓存。
  唯一例外是 `claimSettleDispatch()` 的仲裁槽（`globalThis[Symbol.for("pi.settleDispatch.v1")]`，只存一个事件引用）——
  放在 globalThis 而不是模块级变量，是因为从 npm 装的每个插件各带一份本包副本，模块级变量不共享。
- **失败不抛**：读/写/轮转/判活失败只返回 `undefined` / `false`；环境变量读不懂一律当没写。
  （参数类型错是编程错误，`claimSettleDispatch` / `notifyTag` 这类会直接抛；`createFingerprintCache` 的 `load` 抛错原样上抛，
  错误策略由调用方决定。）

## 安装

**本包不单独启用**：它没有 bin、没有 pi 安装面、没有扩展入口，只是给别的插件/CLI `import` 的库 ——
装成你自己的包的依赖就能用：

```bash
npm i pi-plugin-kit
```

```js
import { agentDir, rotateLogUnique } from "pi-plugin-kit";

const dir = agentDir(); // PI_CODING_AGENT_DIR 或 ~/.pi/agent
const file = `${dir}/state/my-plugin/audit.log`;
rotateLogUnique(file, 2 * 1024 * 1024); // 多进程同写时用它，别用单代的 rotateLog
```

所有函数都是纯的：`env` / `ctx` / `now` 都当参数传（不传才用 `process.env`），所以测试不用碰真环境；
每个函数的具体契约在下面的段落里。

## 进程身份 / 托管口径（跨包唯一一份）

这四件此前在消费包里各手抄一份且已漂移（名单不一致、`cwd`/`sessionId` 三种空值兜底、`deliverAs` 两个默认来源），
现在只在这里实现；全部是纯函数、零宿主 import，`env` 与 `ctx` 都当参数传（测试不用碰真环境）。

- `inChildProcess(env = process.env) → boolean`：本进程是不是子进程/async runner。六个 marker：
  `PI_SUBAGENT_CHILD==="1"`、`Number(PI_SUBAGENT_DEPTH)>=1`、`Number(PI_FABRIC_DEPTH)>=1`、
  `PI_FABRIC_AGENT_NAME` 非空、`PI_SUBAGENT_PARENT_SESSION` 非空、`PI_ASYNC_NATIVE_RUNNER==="1"`。
  与 `pi-agent-handoff/src/config.ts:inChildProcess` 逐条一致（含「空白串算非空」这种现状细节）。
- `bootMarker(env = process.env) → { boot, bootSession }`：`boot` = 「被自动化拉起」（5 个读侧白名单名字：
  `PI_HUB_BOOT` 只认 `"1"`，`PI_AUTO_SESSION_ID` / `PI_BOOT_SESSION_ID` / `PI_RUN_DIR` / `PI_GUARD_DIR`
  trim 后非空即真）；`bootSession` = 这个会话叫什么：`PI_BOOT_SESSION_ID`（trim 后非空）优先，
  `PI_BOOT` 或兼容别名开启 时用固定名 `hub-boot`，否则 `null`（**空串/空白串当没写**，避免
  「`boot:false` 却有 bootSession」的自相矛盾名册记录）。
- `sessionIdentity(ctx, env?) → { pid, sessionId, sessionFile, cwd, boot, bootSession }`：会话身份的**唯一**
  取法。`cwd` = `sessionManager.getCwd()` 优先、空了退 `ctx.cwd`；取不到一律 `null`（不编 `""` /
  `"unknown"` / `"__global__"` 这类包内兜底）。**每处 ctx 属性访问单独 `try/catch`**：失效 ctx（`/resume`、
  会话被替换后）一碰就抛，本函数永不抛。
- `deliverAsOf(message, env = process.env) → "steer" | "followUp"`：消息字段 `deliverAs` >
  `PI_MAILBOX_DELIVER` > 默认 `"steer"`；写法归一（大小写、`followup`/`follow-up`/`follow_up`），
  非法值**当没写**、逐级回退，不抛也不吞消息。与 `pi-mailbox/src/delivery.ts:resolveDeliverAs` 逐条一致。

## 时间/调度与审计落盘（第一批 L0 基元）

- `parseAfter(raw, now = new Date()) → Date`：相对时长解析（中文/英文单位，全角字符先归一化、开头的 `+` 去掉、
  大小写不敏感），在 `now` 上累加；认不出来直接抛（文案与 pi-auto 历史实现一致）。
- `every(intervalMs, fn) → handle`：`setInterval`，间隔下限 1ms，句柄一律 `unref()`。
- `cancel(handle)`：取消句柄（`setTimeout` / `setInterval` 都认，空值安全）。
- `unref(handle)`：`handle.unref?.()`，不拖住进程退出（空值安全）。
- `guard(fn, onError?)`：调 `fn()`，捕获其异常交给 `onError(error)`（缺省空操作）；`onError` 自己抛错也吞掉，
  保证不再把异常抛回定时器回调。
- `appendAuditLine(file, fields = {}, opts = {}) → boolean`：建目录（递归）→ `rotateLogUnique(file, opts.maxBytes ?? DEFAULT_LOG_MAX_BYTES)`
  → 追加 `JSON.stringify({ ts: new Date(opts.now ?? Date.now()).toISOString(), ...fields }) + "\n"`；`ts` 在最前、
  其余字段按 `fields` 原序，失败返回 `false`、不抛。`now` 是可注入参数（测试固定时间戳）。

## 跨进程文件锁原语（waiting 信封 / 投递台账共用）

`pi-auto-core` 的等待箱信封与 `pi-mailbox` 的投递台账各抄过一份逐字相同的「token + 陈旧回收 + TOCTOU 复核」锁；
现在只在这里实现，两个消费方都是薄包装（各自的 `attempts` 与失败审计/告警留在自己包里，本模块**不内置审计/日志**）。

- `acquireFileLock(file, {attempts, staleMs?, retryDelayMs?}) → {lockPath, token} | undefined`：锁文件 = `<file>.lock`，
  `openSync(..., "wx")` 排他创建，锁内写 `{token, pid, at}`。
  - **`attempts` 没有默认值**：必须由调用方显式给出正整数（重试次数是调用方语义：等待件 10 次、投递台账 15 次）；
    缺省/非法 ⇒ 0 次尝试 ⇒ 直接 `undefined`。`staleMs` 默认 5000、`retryDelayMs` 默认 10。
  - 陈旧锁（锁内容 `at` 或文件 mtime 超过 `staleMs`）可按 token 复核后夺取；写入后回读复核仍是本 token 才算持锁
    （TOCTOU：被并发回收者删除/替换则不视为持锁、不删别人的锁，按有限重试继续）。
  - **失败不抛**：拿不到锁一律返回 `undefined`（调用方不得写盘）。
- `releaseFileLock(handle)`：按 token 校验只删自己的锁；锁已被别人换掉返回 `false`（不删）；锁文件已不在视为成功 `true`。
- `reclaimFileLock(lockPath, {staleMs?})`：按 token 复核后回收陈旧锁（两次读记录，token 变了就不删）；返回是否删了。
- `withFileLock(file, opts, fn) → {locked: true, value} | {locked: false}`：拿到锁才执行同步 `fn()`，`finally` 释放。
  拿不到锁不执行 `fn`；`fn` 自己抛的错原样上抛（锁仍会被释放）。

## 文件指纹 + 实例级快照缓存原语

两份配置缓存（`pi-file-write-guard` / `pi-bash-timeout`）底层同构但语义不同（节流/指纹内容/错误策略），只把通用机制下沉到这里，配置解析与错误策略仍留各自包。

- `fileFingerprint(paths, mtimeOf = fileMtimeMs) → string`：路径列表逐个取 mtime，缺文件/读不到记 `"-"`，按原顺序 `join("|")`；任何文件出现/消失/mtime 变化都得到不同指纹。不缓存、不抛。
- `createFingerprintCache({ key?, fingerprint, load, now?, minIntervalMs? }) → { get(ctx), invalidate() }`：实例级「key + 指纹」快照缓存（不是模块级单例）。
  - `key(ctx)` 默认 `ctx?.cwd ?? ""`；`fingerprint(ctx)` 与 `load(ctx)` 由调用方给（指纹可拼 env）；`now` 可注入；`minIntervalMs` 默认 `0`。
  - `get(ctx)`：已有快照且 key 相同、`minIntervalMs > 0` 且 `now() - checkedAt < minIntervalMs` ⇒ 直接返回缓存（连指纹都不重算）；否则算指纹，首次 / key 变 / 指纹变才 `load(ctx)` 并更新；随后更新 `currentKey` 与 `checkedAt`。
  - `minIntervalMs: 0` ⇒ 每次调用都算指纹，变了才重读。
  - `invalidate()` 清快照与节流时间戳，下次 `get` 必重读。
  - `load` 抛错原样上抛（不吞、不半更新快照）；错误策略由调用方决定。

## kickoff 文件指针原语（handoff / peer-agent 共用）

新会话首轮统一只发**文件索引**（不把 brief 正文预注入首轮 token）：

- `prepareKickoff({mode?, brief, briefDir?, briefFile?, meta?, now?}) → {mode, body, briefFile?, briefBytes, created}`：
  给了 `briefDir` 就把 brief 全文归档（`<操作键前24>-<owner前8>.md`，头部带来源/时刻，相同操作不覆盖）；
  `mode` 默认 `pointer`，写盘成功返回 `【交接进度文件】…\n  <绝对路径>` 指针正文，`full` 或写失败退回全文。
  消费方：`pi-agent-handoff`（换会话交棒）与 `pi-peer-agent`（拉起平级会话 / 复用投递）。
- `parseKickoffModel(value)`：完整 `provider/id` 拆为 `{provider, id}`，非法返回 `undefined`，ID 可含 `/`。`matchesKickoffModel(actual, requested)` 精确核对 Pi 对象或完整字符串，不做模糊匹配。
- `kickoffOperationKey({from, cwd, goal, brief, extra?})`：按规范目录和任务内容生成稳定操作键，用于重试去重。
- `kickoffPointerBody(file, bytes?)` / `kickoffBodyFor(...)` / `saveKickoffBrief(...)` / `kickoffBriefPath(...)` /
  `removeKickoffBrief(file, levels?)` / `KICKOFF_POINTER_PREFIX`：底层分件与失败回滚（只删本次新建的空目录归档）。

## 两个非工具函数导出

- `mergeBatch(items, opts)`：同批合并 / 同 `dedupeKey` 只留最新 / 批级投递时机（`deliverAs`）的**唯一**实现，
  纯函数（不改入参、不碰盘、不读 env）；`pi-mailbox` 的 `planDelivery()` 与 `pi-auto` 的 `mergeWakes()`
  都调它（契约门 C24 守这一点）。
- `DEFAULT_LOG_MAX_BYTES`：审计/日志轮转的默认阈值（2 MiB），各消费包的「超过多少就轮转」都指它，
  不要在包里另写一个数。

## settle 派发仲裁

- `claimSettleDispatch(cycle, owner) → { ok: true, owner } | { ok: false, owner, winner }`：**同一个 settle 周期
  最多一个派发者**。`cycle` 就是宿主给 `agent_settled` handler 的那个事件对象（同一次 settle 的所有 handler
  拿到同一个引用），`owner` 只是给人看的名字（`"handoff"` / `"reload-queue"`）。

  用法：派发方在 `pi.sendUserMessage()` **之前**调一次；拿到 `ok:false` 就本次不派发，把自己的 pending 原样留着，
  下一个周期重试（最坏晚一个周期，不会丢、也不会两个一起发）。参数不合法（空 `owner`、非对象 `cycle`）直接抛。

  背景：`agent_settled` 有四方 handler，其中 pi-agent-handoff（派 `/handoff-new`）与 pi-reload-queue（派
  `/reload-later`）都会在 settle 后 `sendUserMessage`，宿主把它们塞进同一条 deferred 队列按调用顺序执行 ——
  顺序取决于扩展注册顺序，撞一起时一个会吃掉另一个的 settle 语义。

## TS 擦类型 loader

本仓多数包的源码是 `.ts`、没有构建步骤；Node 内置类型剥离拒绝 node_modules 下的 `.ts`
（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），所以入口 bin 要先注册一个擦类型 load hook。

- `registerTsStrip(parentURL?)`：给当前进程注册本包自带的 `src/ts-strip-loader.mjs`（`node:module` 的
  `stripTypeScriptTypes`）。之后原生 `import()` 能加载 `.ts`（含 node_modules 下的）。某些发行版 Node
  没编入 TypeScript 支持时 `register()` 会抛 `ERR_NO_TYPESCRIPT`，本函数原样抛出，文案与退出码归调用方。
- `isTypeScriptUnsupported(error)`：识别上面那类错误（`error.code === "ERR_NO_TYPESCRIPT"` 或 message
  提到 TypeScript support），消费 bin 用它区分「环境不可用」与其它启动错误。

## 消息来源标签（notify tag）

插件注入的消息（唤醒/提醒/投递/交接 kickoff/通道入站）一律以标签开头，语法**冻结**：

```
【pi:<source>】<正文>          只有来源
【pi:<source>:<kind>】<正文>   来源 + 事件类别
```

- `source` / `kind` 一律小写 ASCII `[a-z0-9][a-z0-9-]*`，冒号分隔、**必须在开头**；`NOTIFY_TAG_RE` 是唯一判据。
- 没有标签 = **用户自己敲的话**；`kind:"in"` 是约定：带标签但内容是人的话（微信等通道转进来的输入）。
- `tagMessage(text, source, kind)` **幂等**：已带合法标签原样返回（生产者标签优先，投递层不套娃）。
- 生产者清单：`auto`（`idle`/`nudge`/`resume`/`handoff`/`handoff-escalate`/`handoff-unavailable`/`timer`/
  `bg-done`/`bg-timeout`/`bg-lost`/`nightly`/`boot`）、`mailbox`、`handoff:kickoff`、`wechat:in`、
  `wechat:in-stale`、`batch`（kit 自己的同批合并抬头）。
- 为什么写在文本里而不是 `pi.sendMessage` 的 custom message：唤醒类消息必须以 user message 投递（要起一轮、
  要进上下文），跨进程通道（mailbox / 微信 / hub）又只搬字符串。

## 判活与轮转的口径（两处容易被误读）

- `pidAlive(pid, start)`：有 `/proc` 时读 `stat` 的 starttime 判活并核对 `start`；**没有 `/proc` 时退回
  `kill(pid, 0)`** —— 活着返回 `true`，但**证明不了 starttime**，所以给了 `start` 也按活处理；
  只有「读不到、且没有 `/proc`」（`ESRCH`）才 `false`。`EACCES` / `EPERM` 同样按活处理：判死的代价是去抢
  活主人、删活会话的等待件，所以只认「真的不在」。
- `rotateLog(file, maxBytes)`：**单代**轮转，超阈值就 rename 成 `<file>.1`（旧的 `.1` 被覆盖）。只适合
  「一个进程独占一份文件」的日志（`timers/<pid>.json` 那类）。
- `rotateLogUnique(file, maxBytes?, keepMs?, now?)`：**多进程同写**用这一个。超阈值 rename 到
  `<file>.<pid>`（**同 pid 只留最近一代**：同一进程再次轮转就覆盖自己上次那份；跨进程不互覆盖），顺手清旧覆盖式残留 `<file>.1`，再按保留期（`keepMs` 默认 7 天）prune
  `.<pid>` 历史。`state/auto/audit.log`、`state/reload-queue/audit.log` 这类**所有会话共用**的旁路只能用它：
  单代 `.1` 会让两个会话的轮转互相覆盖（同一批证据丢一半）。失败口径同 `rotateLog`：文件不存在 / 没超阈值 /
  rename 失败都 `false`，不抛。`now` 是参数（保留期可注入测试），生产调用点不传。
  `pi-mailbox/src/log.mjs#rotateLog` 已改薄包装委托本包 `rotateLogUnique`（保留旧参数位次与 void 返回）。
- `procPpid(pid)`：`/proc/<pid>/stat` 的父 pid（从最后一个 `)` 之后切，`rest[1]`）；pid 非法/读失败/非正整数（含 pid 1 的 ppid=0）⇒ `undefined`，不抛。
- `procComm(pid)`：`/proc/<pid>/comm`（trim）；读不到 ⇒ `""`。
- `procCmdline(pid)`：`/proc/<pid>/cmdline`（NUL 分隔的 argv 拼成空格分隔的一行）；读不到 ⇒ `""`。
- `procAncestors(pid, {depth?}) → number[]`：祖先链 `[pid, 父, 祖父, …]`（**从自己开始**），最多 `depth` 跳（默认 16）；
  读不到父 pid / 自环（`ppid === 当前`）/ 爬到 `ppid === 1` 即停（1 会进链，之后不再上溯）；非法 pid ⇒ `[]`。
  消费方：`pi-session-registry#isDescendantProcess`（大小写/环检测/`pid===1` 短路仍在消费方）与 `mailbox-send` 的「本会话 pi 进程」上溯。
- `homeDir(env?)`：家目录口径的唯一实现 —— `env.HOME` trim 后非空就用它，否则 `os.homedir()`。`agentDir()` / `expandHome()` 与各消费方共用这一处，不再各写本地 `() => os.homedir()`。
- `expandHome(p, env?)`：`~` / `~/x` ⇒ `<home>/x`（`HOME` trim 后优先，否则 `os.homedir()`）。`~user/x`、
  非字符串、空串**原样返回**，不抛；`agentDir()` 与它共用同一个家目录口径。string 入参在 TS 侧通过 JSDoc
  `@overload` 推导为 `string`，调用方不需要 `as string`。
- `canonPath(p, env?)`：先按 `expandHome(p, env)` 展开 `~`，再 `fs.realpathSync`；路径不存在/读不到则退回
  `path.resolve`。空串/非字符串返回 `""`，不抛。是 registry `canonPath` 与 taskboard `reusableSessionFor`
  的唯一实现（薄委托不重复实现）。
- `parseDurationMs(text)`：严格时长解析（数字 + 单位），解析不了返回 `undefined`；与宽松的 `parseAfter` 分开口径。
- `writeFileAtomic(file, text, opts?)`：文本原子写（tmp + rename；`mode`/`dirMode` 可选，失败清 tmp 返回 `false`）；
  `writeJsonAtomic` 的 JSON 文本写法与它同式。

## 环境变量

本包**自己没有开关**：下表这些变量都是宿主的（pi 本体、subagent 层、pi-hub），本包只在调用方没传 `env`
时读 `process.env` 把它们翻译成布尔值/字符串，**从不修改、也从不要求它们存在**。在你自己机器上要做的
通常就是「不设」；要验证时按「关掉 / 改法」一列临时设一下再删。

| 变量 | 默认 | 关掉 / 改法 |
|---|---|---|
| `PI_CODING_AGENT_DIR` | 未设置（`agentDir()` 回落 `~/.pi/agent`） | 宿主定的 agent 目录；本包只读。想在自己进程里指别处就传 `agentDir({ …env })` 或设这个变量 |
| `PI_MAILBOX_DELIVER` | 未设置（`deliverAsOf()` 默认 `steer`） | `steer` / `followUp`（写法归一）；非法值当没写，删掉即回默认 |
| `PI_SUBAGENT_CHILD` | 未设置 | `"1"` 表示子进程；删掉即不再按子进程算 |
| `PI_SUBAGENT_DEPTH` | 未设置 | `>=1` 即子进程；删掉 |
| `PI_SUBAGENT_PARENT_SESSION` | 未设置 | 非空即子进程（空白串也算非空）；删掉 |
| `PI_FABRIC_DEPTH` | 未设置 | `>=1` 即子进程；删掉 |
| `PI_FABRIC_AGENT_NAME` | 未设置 | 非空即子进程；删掉 |
| `PI_ASYNC_NATIVE_RUNNER` | 未设置 | `"1"` 即子进程/async runner；删掉 |
| `PI_BOOT` | 未设置 | `1` 表示启动器拉起；仍读取已弃用的 `PI_HUB_BOOT` 别名，启动器请改用 `PI_BOOT`。 |
| `PI_AUTO_SESSION_ID` | 未设置 | 非空即算「被自动化拉起」（boot）；删掉 |
| `PI_BOOT_SESSION_ID` | 未设置 | 非空 = `bootSession` 用这个名字；删掉 |
| `PI_RUN_DIR` | 未设置 | 非空即算 boot；删掉 |
| `PI_GUARD_DIR` | 未设置 | 非空即算 boot；删掉 |

要“关掉”这一整类推断，正确做法是**传 `env`**（`inChildProcess({})`、`bootMarker({})`），
而不是去改环境的 global 状态。

## 限制（不做的事）

- **不是可装载的插件**：没有 bin、没有 pi 安装面、没有扩展入口（见上文「安装」），只能被别包/CLI `import`。
- **不落日志、不弹通知、不主动告知失败**：读/写/轮转/判活失败只返回 `undefined` / `false`；只有参数类型错
  （如 `notifyTag` 的非小写 ASCII、`claimSettleDispatch` 的空 `owner` / 非对象 `cycle`）或 `createFingerprintCache` 的 `load` 抛错才抛，那是给调用方抓的。
- **`claimSettleDispatch` 只管进程内**：仲裁槽在 `globalThis`（`Symbol.for("pi.settleDispatch.v1")`，只存一个事件引用），
  只管同一进程内的一个 settle 周期；跨进程互斥用本包的 `acquireFileLock` / `withFileLock`（文件系统锁，不保证 NFS 等网络盘语义）。
- **文件锁不做审计/告警**：`acquireFileLock` 失败只返回 `undefined`；要不要落审计、退避策略多重由调用方决定（`attempts` 必填即为此）。
- **不带单代轮转的多进程安全**：`rotateLog` 只有一代（`<file>.1`，旧的一代被覆盖），多进程同写必须用 `rotateLogUnique`。
- **无 `/proc` 时判活不完整**：`pidAlive` 退回 `kill(pid, 0)`，证不了 `starttime`，给了 `start` 也按活处理
  （`EACCES` / `EPERM` 同样按活）。
- **不读/不校验宿主配置**：只把 env 翻成布尔值/字符串（不写 env、不读 `settings.json`）；消息路由/排队也不在这层，
  `mergeBatch` 只是纯函数合并，投递归调用方。

## 排障（失败看哪里）

- **本包不写日志文件**：没有任何 `*.log` / 状态目录可查；唯一进程内痕迹是上面说的 `claimSettleDispatch` 仲裁槽
  （进程退出即消失）。证据要靠调用方自己落盘（如各包的 `audit.log`）。
- **返回 `undefined` / `false` 就是失败信号**（不抛）：`readJson`／`writeJsonAtomic` 失败、`rotateLog*` 没超阈值或
  rename 失败、`pidAlive` 判「不在」均为这类，调用方应把它当阴性结果而不是异常继续。
- **env 读不懂一律当没写**（空白串、非法值都不生效）：想确认翻译结果就直接把 `env` 传进去调
  （`inChildProcess({})`、`bootMarker({})`、`deliverAsOf(msg, {})`），不用改环境的 global 状态。
- **`claimSettleDispatch` 返回 `ok:false` 不是错误**：说明本周期已有赢家（看返回的 `owner` / `winner`），
  调用方应本次不派发、下个周期重试。
- **自检**：`npm test` 跑 `test/*.test.mjs`；`npm run validate` 含 `npm test` + import 冒烟 + `npm pack --dry-run`。
- **文件锁拿不到**：`acquireFileLock` 返回 `undefined` / `withFileLock` 返回 `{locked:false}` 不是异常（不抛）；先看是不是漏传 `attempts`（无默认值），再看锁文件是不是被活锁占着。
- 已知限制见上一节「限制（不做的事）」。

发布口径：只做加法；删/改导出或改语义要 bump major。
