All materials read and cross-verified (including upstream pi event semantics and the hub side). Delivering the review as the artifact.

```markdown
## 交付块（≤25 行，先给结论）

结论: ① pi-auto 内新增 unit（`src/units/boot/` + `src/policy/boot-brief.ts`）——不构成越权：pi-auto 的自述禁止的是
      「拉起会话」（pi-auto/README.md:3-7、extensions/pi-auto.ts:4-6），boot-brief 不 spawn、只驱动自己所在会话，
      与「叫醒手段就是 pi.sendUserMessage」(README.md:5) 同轴；但 README:7「开机/常驻启动面不在本包」需补一句澄清。
实现轮廓: src/policy/boot-brief.ts 新增 ~90 行（纯函数拼装，可离线单测）· src/units/boot/index.ts 新增 ~120 行
      （闸/认领/注入/审计）· src/kit/paths.ts +8（`bootConsumedRoot()`，同 autoRoot 口径）· src/kit/wake.ts +1
      （WakeKind 加 "boot"）· extensions/pi-auto.ts +6（装配 + session_start 尾部一次调用）·
      test/pi-auto.test.mjs +~110 · test/helpers.mjs +3（`boot(payload)` 带 reason、OWN_ENVS 加 PI_HUB_BOOT）。
消费机制: 否决 ANALYSIS §3 B.2 的「先注入成功→再 rename」。理由：`sendUserMessage` 在扩展面返回 void、失败只走
      emitError（types.ts:1798-1801、agent-session.ts:3568-3574）⇒ 「成功」不可观测。改为 mailbox 的认领口径：
      **同步 rename 认领（CAS）→ 注入 → 同步抛错则 rename 回**（delivery.ts:206-230/306/332-335）；
      不建 ledger（复用 kit 的 audit()，paths.ts:63-83）；consumed/ 落 `<agentDir>/state/auto/boot-consumed/<cwd>/`
      而非项目内 `.pi/`（避免污染 git status 与 gate lane）；不做 sha 闸。
与已有单元的边界: 与 `units/session/start.ts` 互不 import（分层机检 pi-auto.test.mjs:985-1012 + contract-check C8
      :402-437）：start 只管「要不要重排 idle」，boot 只管「这一次进程级 startup 要不要投首轮简报」，注入复用同一个 waker。
风险: ① kill 在「认领→注入」之间会丢一次（consumed 留原件 + audit 可找回；选择「宁可少发一次，不可重发」）；
      ② boot-sessions.json 某条若同时写 `prompt`，hub 会 POST /prompt（boot.mjs:271-282）⇒ 与简报双投，插件无法检测，
         只能靠 prompt:null 纪律；③ 读指针需项目侧新增 `.pi/boot/`，若默认探测 docs/STATUS.md 就是自造文档文法；
         PI_HUB_BOOT 会被 bash/子代理孙进程继承（pi-session.mjs:143 `{...process.env}`）⇒ 必须靠 inChildProcess 早退。
必须写的门禁断言（4 条，含 1 条阴性控制）:
      G1 阴性控制：PI_HUB_BOOT=1 + reason='startup' + INBOX 为空/不存在且无 pointer ⇒ `h.woken().length===0`，
         audit 只有 `boot-brief skip reason=empty-inbox|no-brief`（不得发空消息，对齐 ANALYSIS §4）。
      G2 越权：不设 PI_HUB_BOOT（只设 PI_HUB=1）⇒ INBOX 存在也 `woken()===0`，audit 无 `boot-brief` 行。
      G3 单次消费：同一状态根连开两次 ⇒ 注入 1 次、项目里 INBOX.md 已不在、consumed 1 份、第二次 `skip reason=consumed`。
      G4 认领优先 + 结构不破：stub `pi.sendUserMessage` 同步抛 ⇒ INBOX 回原位、consumed 空；且
         `npm test` 结构用例绿 + `node pi-mailbox/bin/contract-check.mjs` C8 绿 + gate lane kit 无新增原子写成对形状命中。
职责声明候选文案:
      做：`session_start(reason=startup) 且 PI_HUB_BOOT=1 时，把 .pi/boot/INBOX.md（一次性）与 .pi/boot/pointers（工作面指针）
          拼成一条首轮简报投进本会话，并以 rename 认领保证只投一次；不拉会话、不改 hub 配置。`
      不做：`不判断该不该开机拉起（归 pi-hub）；不解析项目文档文法（不猜 AGENTS.md / TASKS §7）；不写第二套状态/账本；
          无 boot 位时一律不注入。`
```

---

# REVIEW-plugins.md — 方案 B 的 pi-plugins 一侧（只读复核，未实施）

复核对象：`boot-brief-20261208/ANALYSIS.md` §1–§4 的插件侧，对照 `pi-auto`（2.0 单元化）、`pi-mailbox`、跨仓 `contract-check`，以及 pi 宿主的事件语义。全部结论附 `文件:行`。**本轮未改任何文件、未跑构建/测试**（门禁需 supervisor 在实现 lane 执行）。

## 1. 落点选择：① pi-auto 内新增 unit（附 README 一句澄清）

| 落点 | 判定 | 证据 |
|---|---|---|
| **① pi-auto 新 unit** | **选它** | pi-auto 的自述限定的不是「不许碰开机」，而是不 spawn、不 loop、不绕信箱：`README.md:3-5`「**不做 loop、不拉起会话**…会话由你自己开…这个包只驱动**它所在的那个会话**…叫醒手段就是 pi 自己的 `pi.sendUserMessage`」；`extensions/pi-auto.ts:4-6` 同文。boot-brief 的全部动作 = 读项目文件 + 向**自己所在会话**投一条 + 记一笔审计，逐项落在已声称的能力内 |
| ② 独立小包 | 否 | 会复制 `kit/paths.ts`（autoRoot/audit/agentDir）、`kit/wake.ts`（合并与注入原语）、`inChildProcess()` 早退、`npm test` 结构用例、`settings.json` 包项、`registry.tsv` 一行、`contract-check` C5/C6/C8 的三份判据 —— 直接违反用户硬要求③「同类代码不膨胀」，且会造出**第二处** `sendUserMessage` 注入策略 |
| ③ pi-mailbox 新来源 | 否 | pi-mailbox 是跨进程文件信箱（`README.md:2-4`、`:20`），本场景是同进程 `session_start` 自注入；走它等于复活 pi-auto 2.0 明确删掉的路径：`pi-auto/README.md`「叫醒语义（2.0 变更）」表 1.x「写 `inbox/<pid>/*.json`，等 pi-mailbox 4s 轮询」→ 2.0「`pi.sendUserMessage` 直投」；且 pi-mailbox 边界是「只在交互会话工作」(`README.md:30`)，与 boot 场景无关 |

**「往 pi-auto 加 unit 是否构成超出声称职责？」——不构成，但有一句必须改。** `pi-auto/README.md:7`「**开机/常驻启动面不在本包**：那是外部项目 `pi-hub` 的 `pi-hub boot`」在字面上把「开机」整块划走，容易被读成「凡是开机相关的都不归我」。实际差别只有一个动词：**拉起（spawn）不归我，拉起之后的这一句归我**。所以实现时必须同步改这一句（+`extensions/pi-auto.ts:4` 头注释），否则就是「实现在做而文档没说」。

**结构约束是否被违反？不违反，且举证：**
- `pi-auto/test/pi-auto.test.mjs:985-1012`：`units/*` 之间零 import；`kit/` 不许 import units；`policy/` 只许 import kit；顶层只许 `contract.ts`。→ 新增 `units/boot/` 只 import `../../kit/*` + `../../policy/*` 合法（`units→policy` 是既有惯例：`units/session/switch.ts:11`、`units/night.ts:14`）。
- `pi-mailbox/bin/contract-check.mjs:402-437`（C8）复刻同一判据 + `pi.extensions` 必须唯一入口（`:433-435`）→ 新 unit **不改** `package.json`，入口仍是 `extensions/pi-auto.ts`。
- 唯一硬约束（本方案必须遵守）：gate lane kit `chk "A:kit 之外无原子写副本（writeFileSync+renameSync）"`（`.pi/plans/plugin-audit-20261208/gate.sh:181-185`）按「同文件成对形状」判红。**`units/boot/` 里只要有 `renameSync`，就不许出现 `writeFileSync`** ⇒ 账本/状态一律走 `kit` 的 `writeJsonAtomic`（`src/kit/paths.ts:46`）或 `audit()`（`paths.ts:63-83`），INBOX 认领只用 `renameSync`。

## 2. 投递路径不重复：同一原语，双投只有一种成因

- **同一原语**：`pi-mailbox/README.md:4`「用 `pi.sendUserMessage(text, { deliverAs })` 注入」；`pi-auto/extensions/pi-auto.ts:36` `createWaker((text, options) => pi.sendUserMessage(text, { deliverAs: options.deliverAs }))`。⇒ boot-brief 必须**复用同一个 waker**（`src/kit/wake.ts:88-140`），不要另写注入函数：waker 已带 50ms 合并、`dedupeKey`、同步抛错的 fallback（`wake.ts:113-118`）与 `wake-delivered` 审计（`:120-126`）。
- **双投的唯一真实成因不是 mailbox，而是 hub 自己的 prompt**：`pi-hub/src/boot.mjs:271-282` `if (decision.prompt) await promptSession(...)` → `POST /v1/sessions/:id/prompt`（`server.mjs:1683-1714`）。mode 非 attached 时该 prompt 直进 pi（`server.mjs:1706-1710`），与 boot-brief 的简报**并列两条 user 消息**。插件侧无法检测 ⇒ 唯一正确的闸是**配置纪律：boot 清单里 `prompt: null`**（与用户当前口径一致；`boot.mjs:183` `item.prompt || null` 天然支持）。
- **attach 模式不会双投**：attached 会话不是 hub spawn 的（`pi-hub/src/registry.mjs:134-141` 走 `AttachedSession`，`pi-session.mjs:143` 的 env 根本不参与）⇒ 没有 `PI_HUB_BOOT` ⇒ 插件不动作。所以**不需要额外的「无 attach」闸**，boot 位由 spawner 自己设，attached 面天然无位。（对齐 REVIEW-hub.md 风险 1：attach 那一格是「静默缺失」，不是「双投更不能当阴性判据」。）
- **需要的闸（3 个，缺一不可）**：`PI_HUB_BOOT=1` && `event.reason === 'startup'` && 非子进程。第三条由 `inChildProcess()` 免费获得——`extensions/pi-auto.ts:34` 在注册任何 handler 之前就 `return`，`src/kit/paths.ts:50-58` 覆盖 `PI_SUBAGENT_CHILD/PI_SUBAGENT_DEPTH/PI_FABRIC_*`；这条不是洁癖：hub 的 env 是 `{...process.env, PI_HUB:"1"}`（`pi-session.mjs:143`），位会随 env 进工具/子代理孙进程。
- 顺带纠正一处命名风险：pi-mailbox 名册里**已有** `boot` 字段，含义是 1.x tmux 托管（`pi-mailbox/contract.md:50`、`src/index.ts:139`、`mailbox-send` 默认跳过）。`PI_HUB_BOOT` 是不同语义（hub 开机 spawn），README/ADR 必须写清二者无关，否则日后读名册的人会把两者混为一谈。

## 3. 消费机制：否决 ANALYSIS 的「先注入成功 → 再 rename」，改为认领优先

**为什么「先注入成功」不可实现（这是本轮最硬的一条证据）：**
- 扩展面的 `sendUserMessage(...)` 返回 **`void`**（`/home/xuqianhui/work/pi-upstream/packages/coding-agent/src/core/extensions/types.ts:1798-1801`）；内部 `runtime.sendUserMessage` 把 Promise 的 rejection 转成 `emitError`（`agent-session.ts:3568-3574`）⇒ 调用方既拿不到「已投递」，也拿不到「投失败」。
- 而且**绝不能 `await`**：`AgentSession.prompt()` 会 `await this._startRun(...)`（`agent-session.ts:2177-2211`），而 `_startRun` 一直 await 到整轮结束（`:1983-1994`）。在 `session_start` handler 里 await 它 = 把 `session_start` 的 emit 卡到整轮跑完（`agent-session.ts:3450`），hub 的 `get_state` readiness（`pi-session.mjs:168-180`）也会被拖住。⇒ **只用 waker 的 fire-and-forget**（`wake.ts:113` 同步 try/catch + `once()` 50ms），handler 内不得 await 注入。
- 因此 ANALYSIS §4「注入前 `sendUserMessage` 抛错 ⇒ `INBOX.md` 原样在」只有**同步抛**这一支成立（`assertActive()` 在扩展失活时抛，`extensions/loader.ts:399-402`）；异步失败一律静默。

**推荐的消费语义（照搬 pi-mailbox 已验证的形状，不发明新状态）：**
1. **同步 CAS 认领**：读 INBOX → 拼简报 → `renameSync(INBOX, consumed/<ISO>-INBOX.md)`（**在任何 await 之前**完成）。
   多实例并发（hub 拉起 + 桌面开机自启）时只有一方 rename 成功，另一方 `ENOENT` ⇒ `audit skip reason=claimed-by-other`，不重投。
2. 注入（`waker.wake({kind:"boot", ...})`）。
3. **同步抛错 ⇒ `renameSync` 回 `INBOX.md`**（= `delivery.ts:306` / `:332-335` 的 `requeueClaimed` 口径）。
4. 审计一行：`{kind:"boot-brief", sha, bytes, inbox:"claimed"|"none", pointers:[…], consumedPath}`。

**逐项回答你点名的风险：**

| 风险 | 本轮判定与处置 |
|---|---|
| `sendUserMessage` 抛错 | 只有同步抛可回滚（见上），回滚动作 = rename back；异步失败接受丢失（审计可见） |
| 断电 / 半写 | 认领是**单次 rename（元数据原子）**，不存在半写文件；简报正文不进磁盘，无「半个 INBOX」问题。真正的窗口是「认领成功、注入未发生就掉电」⇒ 丢一次（用户诉求是「别重发」而不是「必须发」，方向正确），原件在 consumed/ 里可人工找回 + audit 有 claim 行 |
| 同一项目两次开机 | 第一次认领后项目里已无 INBOX.md ⇒ 第二次 `skip reason=no-brief`。**不需要 ledger 闸**（见下） |
| 多实例并发 | rename 的 ENOENT 就是仲裁，无需锁（不引入 `pi-session-integrity` 依赖） |
| `consumed/` + `ledger` 放项目内 git | **否**。`.pi/boot/consumed/` 与 `.pi/boot/ledger.jsonl` 会长期出现在每个被拉起仓的 `git status`（未跟踪），要么每个仓各写一次 `.gitignore`（N 处重复），要么在 gate/审计里被当噪声。**改落 `<agentDir>/state/auto/boot-consumed/<cwd-slug>/`**（`src/kit/paths.ts:57-59` 的 `autoRoot()` 同根，`PI_AUTO_AGENT_STATE` 可覆盖，`contract-check` C5/C6 已守「同根」口径）。取舍：人要看「已消费」得去 state 目录（audit 行里记绝对路径即可补上）；换来的是一分钱 git 污染都没有 |
| ledger.jsonl | **删掉**。它在 ANALYSIS 里唯一的作用是「同 sha 不重复注入」，而认领-rename 已是 CAS；再叠一层账本 = 同一事实两处真源（pi-plugin-kit 刚为这类事立过规矩：registry.tsv 的 kit 行「第二真源而非重复」）。审计直接复用 `audit()`（`paths.ts:63-83`，2 MiB 轮转、写失败不影响会话） |
| sha 幂等键该取什么 | **不作为闸**。若仍要记（仅供事后核「这次投的是哪一版」）：`sha256(INBOX 全文)` 记进 audit 行即可。**路径+mtime 更差**：`touch`、`git checkout` 都会让 mtime 变，变成「同一段文字重复轰炸」；而按内容全局去重又会吞掉「用户第二次写回同样的指令」这一合法场景（同一段话再贴一次是**新**指令） |

**一条不采纳 ANALYSIS 的地方（P1，会变成自造文法）**：§3 B.2「工作面指针…从 AGENTS.md 读到的 canonical open work 路径，缺省 `docs/STATUS.md` 头部 20 行」自相矛盾——ANALYSIS §2 自己把「项目内容文法」判给项目 AGENTS.md（理由：不能造第二套记忆纪律）。插件去猜 AGENTS.md 的哪一段是 canonical、去解析 `TASKS §7` 的标题层级，就是那第二套文法。**最小合规替代**：`.pi/boot/pointers`（纯文本，一行一个条目，只两种形态：`path` = 取头部 20 行、`path:N` = 前 N 行；**零解析、零猜测**）。项目自己维护 ranges（`TASKS/README.md:36-60`），plugin 只做 `readFileSync` + `slice`。`docs/STATUS.md` 连「默认探测」都建议不做——库外硬编码项目路径就是越权的那一步。

## 4. 通信对接：`reason` 的真实来源与老 hub 降级

**`session_start.reason` 的实际取值（已在上游源码核实，不假设）：**
- 取值域：`"startup" | "reload" | "new" | "resume" | "fork"`（`packages/coding-agent/src/core/extensions/types.ts:780-786`）。
- `startup` 的来历：初始 runtime **不传** `sessionStartEvent` ⇒ 默认 `{type:"session_start", reason:"startup"}`（`agent-session.ts:546`）；`main.ts:817` 用 `sessionStartEvent === undefined` 判「初始 runtime」，只有 `/new`、`/resume`、`/fork`、`/reload` 才带非 startup（`agent-session-runtime.ts:237/270/324/345/364/422`）。
- **hub spawn 的形状**：`pi --mode rpc [--session-id X] [--name] [--model]`（`pi-hub/src/pi-args.mjs:60-73`），无 `sessionStartEvent` ⇒ **恒为 `startup`**。
- **一个必须写进文档的精确含义**：带 `--session-id` 打开**已存在**的会话文件时（`main.ts:478-490` → `SessionManager.open`），reason **仍是 `startup`**。所以 `reason==='startup'` 是**进程级**闸（「本进程第一次」），不是「会话级」（「新会话」）。这正好是我们要的（同进程 `/new` 不给新位、也不重投）。
- 附带收益：`reason==='startup'` 同时把「同一个 boot 会话里 `/new` / 交棒」挡在门外（那两种情况 `PI_HUB_BOOT` 仍在 env 里，只靠 env 会二次注入）。

**老 hub（无 `PI_HUB_BOOT`）的降级：什么都不做，且留一行可观测审计。**
- 证据支撑「不兜底」：`units/session/start.ts:1-11` 对 `startup` 故意不排 idle 的理由就是「新开的空会话里谁也没在等接续…是一条 steer 消息是惊吓不是帮助」。开机简报同理——**没有 boot 位就无法区分「开机拉起」与「手机/桌面手开」**，兜底等于给每一次手开会话灌一段项目简报。
- 但「静默」不可运维：老 hub 只给 `PI_HUB=1`（`pi-session.mjs:143`）。建议 `PI_HUB=1 && !PI_HUB_BOOT && reason==='startup'` 时打**一条**（节流一次/会话）`audit {kind:"boot-brief skip", reason:"no-boot-flag"}`。这条比「完全静默」贵 3 行，换来运维能一眼看出「hub 没升级」——与 `hub_too_old` 那次事故（ANALYSIS F2）同类问题不该再靠猜。

## 5. 代码不膨胀：最小轮廓与复用清单

| 文件 | 增量 | 内容 / 复用 |
|---|---|---|
| `pi-auto/src/policy/boot-brief.ts` | +~90 行（新增） | 纯函数 `assembleBootBrief({inbox, pointers}) => string \| null`。**空/空白 ⇒ `null`**（对齐 ANALYSIS §4 阴性控制「不得发空消息」）；正文只由「实读到的内容」拼，绝不出现「（空）」占位。零 fs、零 pi import（`policy` 只 import kit，可纯离线单测） |
| `pi-auto/src/units/boot/index.ts` | +~120 行（新增） | `createBootBrief({ inject, cwd })` → `{ onSessionStart(event, ctx) }`。顺序固定：闸（env/reason/inChildProcess 由入口保证）→ 读 `.pi/boot/pointers` → 读 INBOX → 拼 → **同步 rename 认领** → `inject(...)` → 同步抛则 rename 回 → `audit`。唯一 fs 写是 `renameSync` + `mkdirSync`（**不得出现 `writeFileSync`**，gate.sh:181-185） |
| `pi-auto/src/kit/paths.ts` | +8 行 | `bootConsumedRoot()`：`<autoRoot>/boot-consumed/<cwd-slug>`，与 `autoRoot()`（`:57-59`）同口径（`PI_AUTO_AGENT_STATE` 可覆盖，C5 行为不受影响） |
| `pi-auto/src/kit/wake.ts` | +1 行 | `WakeKind` 加 `"boot"`（`:16`），复用 50ms 合并 / dedupe / 同步抛 fallback / `wake-delivered` 审计 |
| `pi-auto/extensions/pi-auto.ts` | +6 行 | 装配一个 port（`wake: waker.wake`），在既有 `session_start` 尾部（`:104-124`）调一次；**不新增任何监听器** |
| `pi-auto/test/pi-auto.test.mjs` | +~110 行 | G1–G4 四条（见交付块） |
| `pi-auto/test/helpers.mjs` | +3 行 | `boot: (payload = {}) => emit("session_start", payload)`（现为 `{}`，`:120`）；`OWN_ENVS` 加 `PI_HUB_BOOT`（`:20-39`）。**注意**：既有用例靠 `reason` 缺失落进 `startup-rearm-skip`（`start.ts:31-36`），改签名要保证默认 `{}` 不破既有断言 |

**能否把 pi-mailbox 的 claim-rename 抽成共享件？——不要抽。**
- 形态不同：mailbox 的认领是「整批 `*.json` → `.delivering`，逐条 parse/过期/合并，失败整批放回」（`delivery.ts:206-335`），本场景是「单个文件一次 CAS、没有批、没有过期、没有合并」。抽公共件的唯一产物会是一个只被调用一次的 `renameOrNull(file, to)` 三行函数——`pi-plugin-kit` 的既有白名单逻辑（`registry.tsv` 的 kit 行：只收「/proc stat」与「原子 JSON 写」这类**已漂移过**的形状）说明它不收「预期只一份」的东西。
- 换来的耦合更糟：pi-auto 会新增对 mailbox 的依赖，而 `pi-auto/README.md:30-33` 与 `contract-check` C7（`bin/contract-check.mjs:395-400`「pi-auto 不再当信箱写方」）+ 结构用例 `pi-auto.test.mjs:1015-1027`（源码里 `import "…mailbox…"` 即红）**明确禁止**。⇒ 就地 5 行，不抽。

**总共 ~230 行新增 + ~17 行改动**，无新包、无新 npm 依赖、无新状态目录族（只用 `autoRoot()` 下一个子目录）。

## 6. 职责边界复述（供 README / registry.tsv 用）

- **做**：`PI_HUB_BOOT=1` 且 `session_start(reason=startup)` 时，把 `.pi/boot/INBOX.md`（一次性指令）与 `.pi/boot/pointers`（工作面指针）拼成一条首轮简报投进**本会话**，并以 rename 认领保证只投一次；不拉会话、不改 hub 配置。
- **不做**：不判断「该不该开机拉起」（归 pi-hub）；不解析项目文档文法（不猜 AGENTS.md、不解析 `TASKS §7`）；不建第二套账本/状态；无 boot 位时一律不注入；不做跨进程投递（归 pi-mailbox）。

registry.tsv 里 pi-auto 那行 summary 末尾追加一句即可：`；boot-brief：hub 开机会话（PI_HUB_BOOT=1）的首轮简报由本包消费（INBOX.md 认领-rename，不拉会话）`。

## 附：本轮复核限制

- 只读复核：未跑 `npm test` / `node pi-mailbox/bin/contract-check.mjs` / gate.sh，未 `journalctl`；G1–G4 需在实现 lane 执行。
- 未复核 hub 侧是否同意「prompt:null」这条纪律（属 REVIEW-hub.md 范围）；若 hub 侧不愿加 warn，本方案的第 ② 号风险就完全依赖配置纪律。
- `pi-auto/src/units/session/start.ts` 的 `REARM_REASONS` 与 boot-brief **无交集**：boot 会话注入后照旧不排 idle（`start.ts:14`），若用户希望开机会话跑完简报后继续自排活，那是 `auto_switch on` 的事（`README.md`「`on` 时若会话正空闲就立即接上一轮」），不在本方案内。
```

## Review
- Correct: 分层判据、投递原语、消费形状三处都能在源码里对上（`pi-auto/README.md:3-7`、`extensions/pi-auto.ts:34-36`、`pi-mailbox/README.md:4,20`、`bin/contract-check.mjs:402-437`）。
- Finding: P0 — ANALYSIS §3 B.2「先 `sendUserMessage` 成功 → 再 rename」不可实现：扩展面返回 `void` 且失败只走 `emitError`（`types.ts:1798-1801`、`agent-session.ts:3568-3574`），且 `await` 会卡住整个 `session_start`（`:2177-2211`、`:1983-1994`）。最小修法：认领优先（同步 rename CAS）→ 注入 → 同步抛则 rename 回。
- Finding: P1 — `consumed/`+`ledger.jsonl` 落项目内 `.pi/boot/` 会污染每个被拉起仓的 `git status`；改落 `<agentDir>/state/auto/boot-consumed/`（`kit/paths.ts:57-59` 同根），并删掉 ledger（认领即 CAS）。
- Finding: P1 — §3 B.2 的「解析 AGENTS.md / `TASKS §7`」与 §2「文法归项目」自相矛盾；改显式 `.pi/boot/pointers`。
- Finding: P1 — 实现落点必须避开 gate `A:kit 之外无原子写副本`（`gate.sh:181-185`）：新 unit 只许 `renameSync`，不许 `writeFileSync`。
- Finding: P2 — `PI_HUB_BOOT` 将被孙进程继承（`pi-session.mjs:143`），已由 `inChildProcess()` 早退覆盖（`pi-auto.ts:34`、`paths.ts:50-58`），但需在文档写明；`pi-mailbox` 名册的 `boot` 字段是另一语义（`contract.md:50`），勿混。
- Merge verdict: OK with notes — 落点 ① 成立，但必须先改 ANALYSIS 的消费顺序、consumed 落点、指针文法三处，否则实现会写出不可回滚的「先投后删」。