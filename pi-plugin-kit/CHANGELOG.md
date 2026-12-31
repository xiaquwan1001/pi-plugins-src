# CHANGELOG

## 0.6.23 — 2026-12-31

- 新增 `parseKickoffModel`、`matchesKickoffModel`，供派发方和传输端解析、核对完整模型标识。

## 0.6.22 — 2026-12-30（重复能力下沉：跨进程文件锁原语 + /proc 进程树只读原语）

- 新增 `src/lock.mjs` 并在 barrel 显式列名导出 4 名（导出 58 → 66）：`acquireFileLock` / `releaseFileLock` / `reclaimFileLock` / `withFileLock`。
  token + 陈旧回收 + TOCTOU 复核算法从 `pi-auto-core/src/waiting-lock.mjs` 与 `pi-mailbox/src/delivery/ledger.ts` 的逐字重复实现提取；
  本模块不内置审计/日志，`attempts` **没有默认值**（必须显式传，缺省/非法 ⇒ 0 次尝试 ⇒ `undefined`），失败一律不抛。
  消费方：`pi-auto-core`（`waiting-lock.mjs` 薄包装，默认 10 次 + `waiting-lock-failed` 审计）与 `pi-mailbox`（投递台账锁，默认 15 次 + `error.log` 告警）。
- `src/proc.mjs` 扩展只读原语并在 barrel 导出：`procPpid(pid)` / `procComm(pid)` / `procCmdline(pid)` / `procAncestors(pid, {depth})`
  （失败返回 `undefined` / `""` / `[]`，不抛）；`procAncestors` 从自己开始、默认 16 跳、自环与 `pid===1` 截断。
  消费方：`pi-session-registry#isDescendantProcess` 与 `pi-mailbox` 的 `bin/mailbox-send`（`comm==="pi"` 上溯）。
- 新增 `test/lock.test.mjs`（8 例）与 `test/proc-tree.test.mjs`（4 例）；用例 97 → 109。

## 0.6.21 — 2026-12-29

- 新增 `kickoffOperationKey`。按来源、规范目录、目标与 brief 生成稳定操作键；归档以私有权限原子创建，相同操作重试保留首份文件。

## 0.6.20 — 2026-12-29（时长上限 clamp）

- 新增并导出 `MAX_TIMEOUT_MS`（2^31-1 ms，Node `setTimeout` 上限）：`parseDurationMs` 对超上限的安全整数夹紧，`once`/`every` 的延时与间隔同样 clamp，避免超大值在 Node 溢出成 ~1ms。用例 94。

## 0.6.19 — 2026-12-27（boot 通用标识：PI_BOOT + 兼容 PI_HUB_BOOT）

- 新增 `PI_BOOT=1` 作为通用开机拉起开关位（`PI_HUB_BOOT=1` 保留为兼容别名，只认字面量 `"1"`）；新增通用会话名 `PI_BOOT_SESSION`（`PI_BOOT_SESSION_ID` 保留兼容）。
- 新增 `bootFlagEnabled(env)`：开机简报 / 干完播报等“仅开机拉起生效”的闸统一调用它，不把历史 id 类标记当开关；`bootMarker()` 行为对旧 env 完全兼容。
- 消费方：`pi-auto-boot` / `pi-auto` 改用 `bootFlagEnabled`；`pi-peer-agent` 的 `boot:true` 子进程 env 同时发 `PI_BOOT=1` 与兼容的 `PI_HUB_BOOT=1`；`pi-agent-handoff` / `pi-mailbox` 的 boot 标记名单同步（kit 单点）。

## 0.6.18 — 2026-12-26（kickoff 文件指针原语：handoff / peer-agent 共用）

- 新增 `src/kickoff.mjs` 并在 barrel 导出 7 名（导出 48→55）：`prepareKickoff`、`kickoffBodyFor`、`kickoffPointerBody`、
  `saveKickoffBrief`、`kickoffBriefPath`、`removeKickoffBrief`、`KICKOFF_POINTER_PREFIX`。
- 统一两处首轮 kickoff 口径：brief 全文归档为内容寻址 `.md`，新会话首轮只收「文件路径」指针（`【交接进度文件】`），
  不再把 brief 正文预注入首轮 token；写盘失败/`full` 模式退回全文。`prepareKickoff` 返回 `created` 供失败回滚只删新建件。
- 消费方：`pi-agent-handoff 0.15.1`（brief 落盘/指针委托本包，行为不变）、`pi-peer-agent 0.10.0`（首轮与复用投递改指针）。
- 新增 `test/kickoff.test.mjs`（4 例），用例 88→92。

## 0.6.17 — 2026-12-24（新增 audit 原语，解耦 pi-bash-timeout）

- 新增 `src/audit.mjs` 并在 barrel 导出 `audit` / `auditPath` / `auditRoot`（导出 45→48 名）：审计写 `<agentDir>/state/auto/audit.log`（`PI_AUTO_AGENT_STATE` 可覆盖根），JSONL + 唯一名轮转，仍无模块级状态。
- 供 `pi-bash-timeout` 移除对 `pi-auto-core` 的依赖；新增 `test/audit.test.mjs`，用例 85→88。

## 0.6.16 — 2026-12-24（ConfigCache 方案 B-lite：通用 mtime 指纹 + 实例级快照缓存原语）

- 新增导出（barrel 43 → 45 名）：`fileFingerprint(paths, mtimeOf?)`（路径列表 mtime 指纹，缺文件 `"-"`、`join("|")` 拼接）与 `createFingerprintCache({ key?, fingerprint, load, now?, minIntervalMs? })`（实例级 key+指纹快照，`get(ctx)` / `invalidate()`；节流窗口内不重算指纹，`minIntervalMs: 0` 不节流；`load` 错误原样上抛由调用方决定策略）。
- 新增 `src/cache.mjs`，barrel 显式列名导出；仍无模块级状态/缓存（状态全在工厂返回的实例里），README 口径同步。
- 新用例 `test/cache.test.mjs`（mtime 变重读、缺文件指纹、节流窗口、key 切换、invalidate、env 指纹、minIntervalMs=0、load 抛错）；用例 77 → 85。
- 消费方：`pi-file-write-guard` 的 `WriteGuardConfigCache` 与 `pi-bash-timeout` 的 `BashTimeoutConfigCache` 改为复用本原语（各自配置语义/错误策略不变）。

## 0.6.15 — 2026-12-24（dispatch 注释更新）

- `src/dispatch.mjs` 注释注明 pi-auto idle 轻推已删除、pi-reload-queue 已退役，当前仅 pi-agent-handoff 活跃调用 `claimSettleDispatch`；无行为/导出变化，用例 77 未变。

## 0.6.14 — 2026-12-23（README 消费方命名同步）

- README 中 `pi-wechat-gateway` 消费方示例改为 `wechat-gateway-cli`；行为无变化，用例 77 未变。

## 0.6.13 — 2026-12-21（发布面：新增 TS 擦类型 loader 导出随包发布）

- 新增导出 `registerTsStrip(parentURL?)`（给当前 Node 进程注册擦类型 load hook，node_modules 下的 `.ts` 也可原生 `import()`）与 `isTypeScriptUnsupported(error)`（识别 `ERR_NO_TYPESCRIPT` / 缺 TypeScript 支持）；barrel 导出 41 → 43 名。
- 三处 bin 引导（`web-search` 的 `bin/websearch.mjs` / `mcp-server.mjs`、`pi-wechat-gateway` 的 `bin/pi-wechat-gateway.mjs`）改调共享实现，删各自副本。
- 版本 `0.6.12 → 0.6.13`：此前新增的导出只落在本地/源码，已发布 0.6.12 没有它们；消费方下限抬到 `^0.6.13`；用例 75→77。

## 0.6.12 — 2026-12-20（版本漂移修复：补发已合并的 kit 改动）

- 补发内容：`index.mjs` / `src/paths.mjs` 等 592e83c 已合并改动随本版进入 npm tarball；无新增行为变化。

## 0.6.11 — 2026-12-19（`homeDir` 导出 + 用例 73）

- `homeDir(env?)` 从 `src/paths.mjs` 正式导出（barrel 39 → 40 个导出名）；`agentDir`/`expandHome` 与 `pi-auto` / `pi-wechat-gateway` / `pi-hub-client` 共用同一家目录口径（env.HOME trim 后优先，否则 os.homedir()）。
- 新增 homeDir 用例（`test/primitives.test.mjs`）；用例 72→73。


## 0.6.10 — 2026-12-19（包内分域拆分（L0 精简））

- 包内分域拆分（L0 精简）：`index.mjs` 只留逐名 barrel，实现拆 `src/{paths,atomic,log,proc,time,identity,merge-tag,dispatch,helpers}.mjs`；导出集 39 名逐名不变、package files 增 `src`；同步 G5 owners/capabilities/ownership；无行为变化；用例 72 未变。

## 0.6.9 — 2026-12-19（L2 剩余重复收口：tokenizeCommandArgs / clampText / parseEnvPositiveMs + registry pickReusablePeer）

- 新增导出：`tokenizeCommandArgs(args)`（引号感知命令分词）、`clampText(value, max)`（trim 后非空截断）、`parseEnvPositiveMs(env, key, fallbackMs)`（env 正整数毫秒，坏值回落）；新用例 `test/helpers-sink.test.mjs`；用例 69→72。

## 0.6.8 — 2026-12-19（L2 下沉 4 项：glob/sha256/canonicalJson/sessionIdOf/countSpawnsThisHour）

- 新增导出：`globToRegExp`（统一 `**/` 语义与 `\` 归一）、`sha256Hex`、`canonicalJson`、`sessionIdOf(ctx)`（不抛，不可用返回空串）、`countSpawnsThisHour(records, now)`（跳过 reused、窗口 [now-1h, now]）。
- 新用例 `test/sink-primitives.test.mjs`；用例 64→69。

## 0.6.7 — 2026-12-18（描述/README 刷新）

- 描述/README 同步（canonPath / parseDurationMs / writeFileAtomic / expandHome 重载）+ repin 基线；用例 64 未变。

## 0.6.6 — 2026-12-18（capability-converge3 收口）

- capability-converge3 + API 收敛：expandHome 加 JSDoc 字符串重载；新增 canonPath(p, env?) 下沉 registry/taskboard 的 realpath+expandHome 归一；用例 63→64。

## 0.6.5 — 2026-12-18

- `writeJsonAtomic(file, value, opts?)` 新增两个可选选项（默认行为不变：pretty + 不 fsync 目录 + 返回 boolean + 失败清 tmp）：
  `compact`（`true` 写单行 JSON，仍带结尾换行）、`fsyncDir`（`true` 时 rename 后 fsync 父目录，失败静默跳过）。
- `pidAlive`：`/proc/<pid>` 条目 `ENOENT` 时统一回退 `killProbe`（与无 `/proc` 平台同式；ESRCH 仍判死，EPERM/EACCES 算活）——供 `pi-session-registry` 薄包装保持旧口径。
- 用例 59 → 63（`test/kit.test.mjs` 补 compact 单行/默认 pretty、fsyncDir 调用与不调用、失败不残留 tmp、非法入参返回 false 样本）。

## 0.6.4 — 2026-12-18

- 新增并导出两个 L0 基元（能力归属 lane D，此前随 0.6.3 之后提交但未 bump 版本，本版补发到 npm）：
  `parseDurationMs(text)`（严格时长解析：trim + `/^(\d+)(s|m|h|d)$/i`，失败返回 null，isSafeInteger 守卫；自 pi-taskboard 迁入）、
  `writeFileAtomic(file, text, {mode, dirMode})`（文本原子写：原样文本、失败清理 tmp、返回 boolean；自 pi-taskboard pointer 迁入）。
- 用例 53 → 59（`test/kit.test.mjs` 补 writeFileAtomic 阴/阳性样本与 parseDurationMs 边界）。
- 消费方：pi-taskboard 迁入并同步 pin 0.6.4；其余消费方维持既有 pin（0.6.3 / 0.6.1，0.6.4 为 additive 无需 repin）。

## 0.6.3 — 2026-12-18

- 能力归属收敛第一批：新增并导出 6 个 L0 基元——
  `parseAfter`（相对时长解析，自 pi-auto 迁入）、`every` / `cancel` / `unref` / `guard(fn, onError?)`（定时句柄，自 pi-auto 迁入；`guard` 捕获异常转给 `onError`、缺省空操作）、`appendAuditLine(file, fields, opts?)`（建目录 + `rotateLogUnique` + 追加 `ts` 在前的 JSONL，失败返回 `false` 不抛）。
- 消费方迁移：pi-auto `src/kit/{duration,schedule,paths}.ts` 改薄转出/委托；pi-agent-handoff / pi-peer-agent / pi-reload-queue 的审计包装改走 `appendAuditLine`（对外签名与 JSONL 字段不变）。
- 用例 44 → 53（`test/primitives.test.mjs`：时长正反例、句柄 unref/cancel、guard 回调与默认 onError、appendAuditLine 字段序/轮转/写失败）。消费方 `pi-auto` / `pi-agent-handoff` / `pi-peer-agent` / `pi-reload-queue` / `pi-session-registry` 同步 pin `0.6.3`。

## 0.6.2 — 2026-12-18

- README 补「限制（不做的事）」与「排障（失败看哪里）」两节：非可装载插件、不落日志/不抛（除参数类型错）、不跨进程仲裁、单代轮转与无 `/proc` 判活限制、不读宿主配置；失败信号（`undefined`/`false`）、env 读不懂按没写、`claimSettleDispatch` 的 `ok:false` 与自检入口。无代码/行为变化，用例数未变（44）；消费方仍精确 pin 0.6.1，无需 repin。

## 0.6.1 — 2026-12-13

- 发布本版把此前「未发布」的抬头精简真正带上 npm：`mergeBatch()` 抬头
  `【pi:batch】同一批到达（共 N 条，多半是同一轮里排的几个到点唤起），按顺序处理：` →
  `【pi:batch】同批 N 条（同一轮到点的几条），按序处理：`（55 → 42 字符；消费方看到的正文同步变短）。
  用例 43 → 44（抬头 ≤45 字符的预算断言）。
- 起因：0.6.0 发布后又改了源码没发版，于是「钉 0.6.0」的 8 个消费者从 npm 装到的是旧文案 ——
  本版起 `check-release-face.sh --content` 会把这类漂移判红。

### 合并抬头精简（随本版发布）

- `mergeBatch()` 抬头 `【pi:batch】同一批到达（共 N 条，多半是同一轮里排的几个到点唤起），按顺序处理：`
  → `【pi:batch】同批 N 条（同一轮到点的几条），按序处理：`（55 → 42 字符；消费方看到的正文同步变短）。
- 用例 43 → 44（新增一条抬头 ≤45 字符的预算断言）。

## 0.6.0 — 2026-12-12

**settle 派发仲裁（只做加法，既有导出签名不动）**

- 新增 `claimSettleDispatch(cycle, owner)` —— 同一个 settle 周期最多一个派发者。`cycle` 就是宿主给
  `agent_settled` handler 的事件对象（`extensionRunner.emit()` 对同一次 settle 的所有 handler 传同一个引用，
  所以引用相等就是周期 ID，不需要时间窗、也不受注册顺序影响）。
- 仲裁槽挂 `globalThis[Symbol.for("pi.settleDispatch.v1")]`：从 npm 装的每个插件各带一份本包副本，
  模块级变量在那情况下**不共享**，仲裁会失效。这是本包唯一一处进程级状态（只存一个事件引用）。
- 消费方（2026-12-12 同时上线）：`pi-agent-handoff` 的 `/handoff-new` 派发、`pi-reload-queue` 的
  `/reload-later` 兑现；拿不到仲裁时都不清 pending，落一条 `deferred` 审计，下个周期重试。
- 用例 41 → 43（同一周期第二个派发者被拒 + 槽在 globalThis + 参数非法抛）。

## 0.5.0 — 2026-12-11

**多进程同写的唯一名轮转 + 家目录展开（只做加法，既有导出签名不动）**

- 新增 `rotateLogUnique(file, maxBytes?, keepMs?, now?) → boolean` —— 超阈值 rename 到 `<file>.<pid>`（谁都不
  覆盖谁），顺手清旧覆盖式残留 `<file>.1`，再按保留期（默认 7 天）prune `.<pid>` 历史。与
  `pi-mailbox/src/log.mjs:rotateLog` **同语义**：那份因「契约出口零 `pi-plugin-kit` 运行时依赖」
  （`presence.mjs:13`）留在自己包里，不回流；两处口径要一起改。`now` 是参数而非函数内唯一时间源（保留期可注入）。
  消费方切过去：`pi-auto` 的 `state/auto/audit.log`、`pi-reload-queue` 的 `state/reload-queue/audit.log`
  都是**多个 pi 进程共用**的旁路，单代 `.1` 会互相覆盖（= 2026-12-07 mailbox 修过的同一事故形态）。
- 新增 `expandHome(p, env?)` —— `~` / `~/x` ⇒ `<home>/x`（`env.HOME` trim 后非空，否则 `os.homedir()`）；
  `~user/x`、非字符串、空串**原样返回**，不抛。`agentDir()` 与它共用同一个 `homeDir()`，消掉
  `pi-auto/src/kit/paths.ts` 与 `pi-agent-handoff/extensions/pi-subagents-support.ts` 两处手抄。
- 单代 `rotateLog()` 保留不动（自己独占一份文件的消费方还用它）。

## 0.4.0 — 2026-12-11

**进程身份 / 托管口径四件套（只做加法，既有导出签名不动）**

L4 职责矩阵调查（r12，内部计划 §2 d7/d8、§3.2）指出的「共享叶子仍手抄」和「env 读在 import 时固化」，
本批先把叶子收到 kit，消费方迁移另走一条 lane。

- 新增 `inChildProcess(env?)` —— 六个 marker（`PI_SUBAGENT_CHILD` / `PI_SUBAGENT_DEPTH` / `PI_FABRIC_DEPTH` /
  `PI_FABRIC_AGENT_NAME` / `PI_SUBAGENT_PARENT_SESSION` / `PI_ASYNC_NATIVE_RUNNER`），与
  `pi-agent-handoff/src/config.ts` 现行实现逐条对齐（替代 `pi-auto/src/kit/paths.ts` 与 `config.ts` 两份手抄；
  `config.ts:64` 声称的 gate 文本对拍实际不存在）。
- 新增 `bootMarker(env?) → { boot, bootSession }` —— 五个读侧白名单名 + `PI_HUB_BOOT==="1"` 开关位；
  `bootSession` 优先 `PI_BOOT_SESSION_ID`，只设开关位时给固定名 `hub-boot`（替代 d8 的三份：
  handoff 5 名 / mailbox 4 名 / pi-auto 只看 `PI_HUB_BOOT`）。
- 新增 `sessionIdentity(ctx, env?) → { pid, sessionId, sessionFile, cwd, boot, bootSession }` —— `cwd` 按
  mailbox 写实口径（`getCwd() || ctx.cwd`），空值统一 `null`；每处 ctx 访问单独 `try/catch`，失效 ctx 不抛。
- 新增 `deliverAsOf(message, env?) → "steer" | "followUp"` —— 消息字段 > `PI_MAILBOX_DELIVER` > 默认
  `steer`，非法值当没写（与 `pi-mailbox/src/delivery.ts:resolveDeliverAs` 逐条一致）。
- 用例 26 → 35（`test/kit.test.mjs`：inChildProcess 3 条 / bootMarker 2 条 / sessionIdentity 3 条 /
  deliverAsOf 2 条）。阴性控制：删掉某个 marker ⇒ 逐个 marker 用例红；把 `PI_HUB_BOOT` 从开关位改成
  「非空即真」⇒ `"true"` 用例红；`sessionIdentity` 去掉 try/catch ⇒ getter 抛异常的用例红；
  `deliverAsOf` 把非法值当成 `steer` 短路 ⇒ env 回退用例红。
- **口径写实**：`bootMarker` 把 `PI_BOOT_SESSION_ID` 的空串/空白串当没写（mailbox 现状的 `??` 会留 `""`，
  于是出现 `boot:false` 却带 `bootSession` 的名册记录）；`inChildProcess` 的两个名字 marker 不 trim
  （照抄源实现，空白串算非空），按「现状优先」保留。

## 0.3.0 — 2026-12-10

**消息来源标签（notify tag）：`【pi:<source>】` / `【pi:<source>:<kind>】`**

插件注入的消息（唤醒/提醒/投递/交接 kickoff/通道入站）一律以该标签开头，用来**机械区分**
「用户自己敲的话」（无标签）与「哪个插件、因哪件事注入的话」。语法与判据在 `pi-plugin-kit`
（`notifyTag` / `parseNotifyTag` / `tagMessage` / `NOTIFY_TAG_RE`）；`kind:"in"` 是约定：
带标签但内容是人的话（微信等通道转进来的用户输入）。

- 新增 `notifyTag(source, kind?)` / `parseNotifyTag(text)` / `tagMessage(text, source, kind?)` / `NOTIFY_TAG_RE`
  （3 条用例：参数非法必抛、只有开头标签算数、`tagMessage` 幂等不套娃）。
- `mergeBatch()` 的合并抬头从 `【pi-auto 汇总 N 条】` 改成 `【pi:batch】同一批到达（共 N 条…）`：
  合并是 kit 层的事，不该冒用某个插件的名字（pi-mailbox 也在用这条抬头）。

## 0.2.1 — 2026-12-09

- **文档修正，无代码变化**（2026-12-09 审计 A2-F4/F16）：README 写实 `pidAlive` 的无 `/proc` 口径 —— 退回
  `kill(pid, 0)`：活着 `true`；证明不了 starttime 时按活处理；只有读不到又没有 `/proc` 才 `false`
  （删掉「无 `/proc` 的平台恒 `false`」的旧说法，与 `index.mjs` 的失败口径一致）。导出清单补
  `mergeBatch`（同批合并 / 同 key 去重 / 批级时机的唯一实现）与 `DEFAULT_LOG_MAX_BYTES`（2 MiB 阈值单源）；
  `rotateLog` 标注**单代 `.1`**、多进程同写会互相覆盖，要保住每一代证据用 `<file>.<pid>` 变体（见 pi-mailbox）。
- **发布面（无代码变化）**：`homepage` / `bugs` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`；`description` 补批合并（`mergeBatch`）与原子写。上面那条 README 修正随本版**第一次**出现在 npm 页面（0.2.0 的 tarball README 还是旧文案）。
- 消费方 pin：`pi-agent-handoff` / `pi-auto-unattended` / `pi-file-write-guard` / `pi-mailbox` / `pi-reload-queue` / `pi-session-integrity` / `pi-web-search-local` / `pi-wechat-gateway` 同批抬到 `0.2.1`。

## 0.2.0 — 2026-12-09

- **新增 `mergeBatch(items, opts)`：同批合并 / 同 key 去重 / 批级投递时机（S1 单点化）**。此前这套规则在
  `pi-mailbox/src/delivery.ts:planDelivery()` 与 `pi-auto/src/kit/wake.ts:mergeWakes()` 各写一份，已经漂移过
  （信箱按文件名做同刻序，wake 按入队序）。现在是纯函数（不改入参、不碰盘、不读 env、零宿主 import）：
  同来源（默认 `from === "pi-auto"`，可用 `isSource` 覆盖）才参与合并与去重；同 `dedupeKey` 只留最新
  （先比 `ts`，相等/解析不出时比 `orderOf` —— 信箱传文件名、wake 传下标）；批里任一条 `followUp` ⇒ 整批
  `followUp`；不足两条不包装（`merged: null`，原样单发）。落选者以 `dedupe:<key>` 进 `dropped`（与信箱
  `logs/dropped.log` 的口径一字不差）。语义以两个消费方的现状为准，**不新增能力**。
  用例 12 → 23（`test/merge-batch.test.mjs`：空批 / 无 key / 同 key 同刻 / followUp 混批 / 非来源原样 /
  字面快照 / wake 口径 / 200 批固定种子随机语料的性质对拍 / 纯函数性）。阴性控制：去掉 `followUp` 传播
  ⇒ 快照与随机语料两条红；把 `ts` 同刻的回落从 `orderOf` 删掉 ⇒ 同 key 同刻用例红。
- **原子写的 tmp 名带 pid（`<file>.<pid>.tmp`）**：固定 `<file>.tmp` 时两个进程写同一个目标会互相踩
  （一个进程 rename 走另一个进程刚写了一半的文件），失败清理也可能删掉别人正在写的中期件。现在各写各的
  名字、各清各的。用例 10 → 11（别人的 tmp 不被改名也不被清理）。
- **`pidAlive` 的失败口径写实**：`EACCES`/`EPERM`（进程在，只是本 uid 读不到它的 `/proc` 项）判**活**——
  此前读不到即判死，调用方会因此去抢活主人 / 删活会话的等待件；没有 `/proc` 的平台退回 `kill(pid, 0)`
  探测（`ESRCH` 才算死，`starttime` 证明不了时按活处理）。`/proc/<pid>/stat` 解析抽成 `startTimeOfStat`，
  `procStart` 行为不变。
- 初始包：`agentDir` / `readJson` / `writeJsonAtomic` / `rotateLog` / `procStart` / `pidAlive` / `shellQuote` /
  `once` / `localDate`（零宿主依赖、零状态、失败不抛），自带 `node --test` 用例。
- 消费方：`pi-auto` / `pi-agent-handoff` / `pi-file-write-guard` / `pi-session-integrity`（各包
  `dependencies` 精确 pin `0.1.0`）。**发布顺序：先发本包、再发消费包**；本包只做加法，删改导出要走 major。

### 后续可做

- 原子写还没完全收口：`pi-auto/src/units/bg/store.ts`、`pi-auto/src/units/timer/store.ts`、
  `pi-session-integrity/src/paths.mjs` 仍各自 tmp+rename，应改调 `writeJsonAtomic`（本批不扩范围）。
  registry 的断言已相应收窄：只有 `/proc` stat 解析是「只在本包」并由 gate 机检。
