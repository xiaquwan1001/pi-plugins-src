# 自研插件「接口 / 契约 / 错误返回 / 隐耦合 / 依赖稳定性」审计（2026-12-05）

范围：`~/pi-plugins` 下 13 个自研/附属插件（12 TS/MJS + 1 Python + bash）。`pi-archimedes` 是上游 fork，只看接口面，不审实现。
方法：读源码 + 契约两侧对读 + 两个**现场实测**（env 分歧、plan.json 前向兼容）+ 全仓 gate 实跑。
另一份同日报告 `.pi/plans/plugin-quality-audit-20261205/REPORT.md` 偏管理与测试覆盖，本报告只回答这六个问题，不重复它的条目（重复处只写「已核实已修」）。

基线（本次实测，全部 rc=0）：

```
context-meter 17 | firefox-browser-prompt 3 | pi-agent-handoff 18 | pi-auto 57(+2 shell suites)
pi-mailbox 10 | pi-review-chain 11 | pi-session-lock 8 suites OK | pi-sub-view 22 | pi-undo 8
pi-wechat-gateway 45 | web-search 16 | pi-sessions-index unittest OK | pi-file-write-guard 47 (vitest) + tsc
13/13 仓 git 干净、无未推提交；pi-plugins doctor「整体：正常」
```

---

## 0. 结论

- **接口（对外工具 / CLI / 导出）清晰度：好。** 13 个包里 11 个有单一公开入口（`pi.registerTool`/`bin`），参数校验、`isError` 路径、退出码都能指回去。没有"多入口各写一套"的乱象。
- **数据传递契约：这是唯一成体系的欠账。** 插件之间靠**文件协议**通信，共 8 类文件、5 个写方、无 schema 版本、无单一真源。跨语言的同一份知识（slug / hash / 锁 / 目录根）靠"注释保证 + 一条对拍"维持，其中一条对拍只覆盖了 slug。
- **错误返回：风格不一致但都可用。** 好的：session-lock 枚举 state、write-guard 有界逃生、web-search 错误脱敏、mailbox-send 有退出码 0/1/2/3。差的：`pi-mailbox`、`pi-auto` 的投递链是**故意 fail-silent**（错误只进 `error.log`/`audit.log`），一旦契约漂移就是静默不投，没有一条能被用户看见的自检。
- **隐耦合：3 处必须整改**（mailbox 目录、pi-auto 状态根、agent-handoff 的二进制补丁），其余是"可接受的共享知识多副本"。
- **功能与声称：基本相符。** 只有 1 条实质性不符：`pi-sub-view` README 声称的 gate A1–D5 在仓外，克隆后不可复跑。另修正**早前审计的一处误判**（pi-tui 不是内部符号，见 §5）。
- **依赖可能变化的 API：2 处高风险**，都落在第三方/上游产物上：`@tencent-weixin/openclaw-weixin/dist/**` 深引、`pi-subagents` bundle 文本打补丁。

需要动手的清单：P1 六条（§1）、P2 六条（§2）、P3 四条（§3）。

---

## 1. P1：会静默失效 / 数据错位

### 1.1 信箱目录有 4 个名字，读方一个都不认 —— 一设就静默不投

| 侧 | 位置 | 目录来源 |
|---|---|---|
| 读（唯一） | `pi-mailbox/index.ts:28` | 硬编码 `~/.pi/agent/mailbox`，**不读任何 env、也不跟 `PI_CODING_AGENT_DIR`** |
| 写 | `pi-mailbox/bin/mailbox-send:37` | 同上硬编码 |
| 写 | `pi-auto/src/state.ts:361` | `PI_AUTO_MAILBOX_DIR` |
| 写 | `pi-session-lock/follow.mjs:246`、`core.mjs:320` | `PI_MAILBOX_DIR` |
| 写 | `pi-wechat-gateway/src/config.ts:73` | `PI_WECHAT_MAILBOX` |

`pi-session-lock/core.mjs:313` 的注释已经记录了这件事（"pi-mailbox 固定用 ~，不跟 PI_CODING_AGENT_DIR"），但**没有哪个写方去跟随读方的真源**：三个写方各有一个"自己的"覆盖名。任一方被设置（或有人按惯例设 `PI_CODING_AGENT_DIR` 做隔离测试），消息就落进没人轮询的目录 —— 而 `pi-mailbox` 的设计是"任何异常都吞掉写 error.log"，所以表现为"发了没反应"，日志里也只有写方自己的投递成功记录。

整改：
1. 统一 `MAILBOX_DIR = PI_MAILBOX_DIR || <agentDir>/mailbox`，读方（`pi-mailbox/index.ts`）与 4 个写方共用；`PI_AUTO_MAILBOX_DIR`/`PI_WECHAT_MAILBOX` 保留为别名（读三个名、`PI_MAILBOX_DIR` 优先）并标注 deprecated。
2. 读方启动时（`session_start` 已有钩子）做一次**契约自检**：目录存在 → presence 文件能被自己解析 → 名字表与写方文档一致；不一致时 `ui.notify` 一次（这是唯一能让人看见的通道，别再只写日志）。
3. 加一条 cross-plugin 测试：写方构造 payload → 读方 `planDelivery()` 能全额投递（现在 `planDelivery` 是导出的纯函数，直接可用）。

### 1.2 `PI_AUTO_STATE_DIR` 在同一个插件里有两个不相容的含义（实测）

```bash
# 复现：HOME=$T PI_AUTO_STATE_DIR=$T/s
bash -c 'source pi-auto/lib.sh; echo $PI_AUTO_PLAN_FILE; echo $(pi_state_file session-1); echo $PI_AUTO_AGENT_STATE/timers/req'
  → $T/.pi/agent/state/auto/plan.json      # bash 的 plan
  → $T/s/session-1.json                    # bash 的运行态
  → $T/.pi/agent/state/auto/timers/req     # bash 的计时器请求目录
node -e "import('pi-auto/src/state.ts')"   # autoRoot()=PI_AUTO_STATE_DIR
  → autoRoot $T/s ；planFile $T/s/plan.json ；timersReqDir $T/s/timers/req/123
```

后果（只在设了 `PI_AUTO_STATE_DIR` 时，默认不设所以现在没炸）：
- `plan.json` 两处读：CLI/daemon 认 `.pi/agent/state/auto`，扩展认 `$PI_AUTO_STATE_DIR` ⇒ `auto_schedule` 写的预约 daemon 永远看不到；
- `timers/req/<pid>` 两处写读 ⇒ `pi-auto timer set` 永远投不到插件；
- 扩展写的 `session-<pid>.json` 落在 `$PI_AUTO_STATE_DIR`，而 `lib.sh:170/185/686/731` 扫 `$PI_AUTO_AGENT_STATE/session-*.json` ⇒ **daemon 看不到任何会话状态**，`keepAlive`/`retired`/工单指纹判据全部失效，会重复拉起。

整改：TS 侧 `autoRoot()` 改成 `PI_AUTO_AGENT_STATE || <agentDir>/state/auto`（与 bash 同名同义），`PI_AUTO_STATE_DIR` 只留给 CLI 的运行态（`pi_state_file`/`sid.*`/`.locks`）。顺手在 `test/parity.test.mjs` 加一格：同一 env 下 bash 与 TS 解析出的 plan/session/timers 路径必须逐字相同（现在该文件已 import 双方，改造成本≈10 行）。

### 1.3 `plan.json` 没做版本校验，TS 侧静默降级并丢未知顶层键（实测）

```bash
# plan.json 写 {"version":3,"extraTop":{...},...}，调 updatePlan 改 today.prompt
→ 写回 {"version":2, ...}，extraTop 消失；projects[].unknownField 保留
```

- `src/state.ts:493/558`：`readPlan` 只取 `version|today|projects|schedules` 四个键，`updatePlan` 无条件 `plan.version = 2` —— 未来版本字段被静默丢弃；调低版本也无声。
- bash 侧 `pi_plan_apply` 用 `jq` 变换，**保留**未知键 —— 于是"同一份 plan 被谁写"决定它是否丢字段。
- `readPlan` 遇到 `version > 2` 应该拒绝写（返回错误 + 让工具报 `isError`），而不是降级重写。

整改：`readPlan` 里加 `version` 判据（`>2` ⇒ 只读/拒写并提示升级插件）；写回时用 `{...raw, ...mutated}` 保留未知顶层键；bash 侧 `pi_plan_apply` 保持原样即可。

### 1.4 `pi-agent-handoff` 的无人值守交接依赖「给第三方 bundle 打文本补丁」

- `bin/pi-agent-handoff-patch` 用文本锚点在 `~/.pi/agent/npm/node_modules/pi-subagents/bundle/chunk-*.js` 里插函数（`MARK = /* pi-switch-policy patch */`，锚点 `function createSessionSwitchGuard(deps) {`）。
- 触发链路：`session_handoff` → `agent_settled` → `/handoff-new` → `ctx.newSession()` → pi-subagents 的 session-switch guard 弹 TUI select。**补丁不在 = 无人值守场景永久卡在弹窗**（TUI select 无 timeout）。
- 失效通道：`pi install npm:pi-subagents` / `npm i` / 升级版本都会重写 bundle；`subagentsPatchState()`（`extensions/pi-agent-handoff.ts:196`）只做文本 grep，且**只在 session_start 时 warn 一次**；`--check` 的锚点不匹配返回 `anchor-mismatch` 但 apply 路径只返回 3，没有接进 `npm run validate`。

整改（上游合并前的最小硬化）：
1. `PI_AUTO_HANDOFF=auto` / `AUTO_SWITCH` 场景把"补丁在位"变成硬前置：不在位就退回 `remind` 并在 tool 结果里写明原因（现在只在 session 起始 warn 一次，容易被刷掉）。
2. `npm run validate` 追加 `bin/pi-agent-handoff-patch --check`（未装 pi-subagents 时 rc=2 允许，只要求"装了就必须 patched"）。
3. 锚点不匹配时给出可操作错误（现在的文案已经是"开 issue"，够用），并**不要**静默 skip 其余目标。
4. `--revert` 用备份文件名 `chunk-*.js` 回毒；chunk 名随版本变化，回填可能把旧 chunk 留在目录里 —— 回毒后应校验 bundle 目录文件集合与备份时一致。

### 1.5 `pi-wechat-gateway` 深引第三方 `dist/`，版本只锁到 minor，且无运行时冒烟

- 4 处 `await import("@tencent-weixin/openclaw-weixin/dist/src/{api/api.js,messaging/send.js}")`（`src/gateway.ts:310-323`，`src/login-worker.ts:19`）。
- 该包 `package.json` **没有 `exports` 字段**（当前允许深引），依赖声明 `^2.4.10` —— 下一个 minor 就能改目录结构；一旦加上 `exports`，深引立刻解析失败。
- 跨界调用一律 `as never`（`gateway.ts:319/323`），**没有任何返回体形状校验**；`runGateway` 只对 `resp.ret`/`resp.msgs` 做了防御（`gateway.ts:344-352`），`sendMessageWeixin` 的返回不查。
- 失败表现：`poll-failed` 进日志 + 指数退避，属于"静默降级为收不到消息"。

整改：锁精确版本 `"@tencent-weixin/openclaw-weixin": "2.4.10"`；启动时一次 `probeVendor()`（4 个符号 typeof 检查，缺就给明确的启动错误 + 非 0 退出）；`npm run validate` 加一条 import 冒烟（现在 `check` 只 import 自己的 router/queue）。

### 1.6 `pi-sub-view`：直写上游内部控制通道 + 仓内零覆盖 + gate 在仓外

- `lib/steer.mjs:3-10` 自述契约来自 `pi-subagents src/runs/background/control-channel.js`（"0.90.0 实测"）。上游公开导出的是 `pi-subagents/control-channel`，但那里只暴露 `requestAsyncStop` —— **写 steer 请求没有公开 API**，所以文件协议是唯一路。这是"必须做但必须标注"的耦合：需要把"上游改布局"变成**响亮的失败**，现在 `readReceipt` 在 `status.json` 缺失/结构变化时返回 `undefined`，UI 只显示"未拿到回执"。
- `npm test` 只覆盖 `test/inspector-plugin.test.mjs`、`test/terminal.test.mjs`（22 条）；`view.mjs`（1000+ 行渲染/跟随/搜索）+ `lib/steer.mjs` + `lib/runs.mjs` + `lib/sessions.mjs` **仓内 0 测试**。
- README:144 声称的验收 gate（A1–A11 / B1–B6 / C1 / D1–D5）实体在 `~/pi-plugins/.pi/plans/pi-sub-view/gate.sh`（675 行），**不在仓里** ⇒ 克隆/publish 后无法复跑，"声称可复查"不成立。

整改：把 `gate.sh` 收进仓（`tests/gate.sh` + `npm run gate`），至少把 A2（只读不变量）、B2–B4（steer 请求体 + 回执）、C1（打包面）落地；`resolveAsyncRun`/`readReceipt` 在读不到 `status.json`/`steering.recent` 时区分"run 已回收"与"上游布局变了"（后者报错并带一版字段清单）。

---

## 2. P2：契约无真源 / 契约外依赖 / fail-open

### 2.1 信箱文件协议：5 写 1 读，无 schema、无版本、必填靠约定

presence（`presence/<pid>.json`）：读方关心 `pid/cwd/heartbeatAt/boot/busy`，写方 `pi-mailbox/index.ts:236-256` 给 11 个字段；写方 `pi-wechat-gateway` 的 `Presence` 类型只声明 5 个 —— 谁改字段名都不会报错，只会静默读不到（读不到 ⇒ 路由落 `pending` ⇒ "发了没反应"）。
inbox（`inbox/<pid>/*.json`）：`text/from/ts/expiresAt` 是共约；`cwd/kind/dedupeKey` 只有 pi-auto 写、pi-mailbox 读（`planDelivery` 只认 `from==="pi-auto"`）。
时间戳三种写法并存：ISO-Z（gateway/pi-auto）、`%Y-%m-%dT%H:%M:%S` 无时区（mailbox-send:153）、文件名毫秒前缀（pi-auto 去重用）。

整改：新建 `pi-mailbox/contract.md`（或 `contract.mjs`，读时校验 + 写时构造两用），声明必填/可选/未知字段策略（缺必填 ⇒ 拒收进 `.bad` 并记日志），加 `contractVersion: 1`。这是投入最小、收益最大的一步：5 个写方一个读方都指同一份。

### 2.2 共享知识的副本与对拍覆盖不对齐

| 逻辑 | 副本 | 对拍 |
|---|---|---|
| `slugFor` | pi-auto `src/state.ts:85` / `lib.sh:40` / wechat `src/slug.ts` | ✅ `parity.test.mjs` + `wechat/test/router.test.mjs`（后者拿不到 pi-auto 会**显式 skip**） |
| `inChildProcess` | pi-auto 6 个 env 判据（`state.ts:95`）/ agent-handoff 4 个 | ❌ 无，且**判据集不同**（缺 `PI_SUBAGENT_PARENT_SESSION`、`PI_ASYNC_NATIVE_RUNNER`）⇒ 某些子代理形态下 handoff 工具照样注册，允许子进程替换父会话 |
| `agentDir()` | session-lock `core.mjs:35` / write-guard `src/config.ts` / pi-auto `state.ts:70` / sub-view `lib/sessions.mjs:8` / agent-handoff `extensions/...:47` | ❌ 5 份各写 |
| 会话 jsonl 增量 tail + 渲染 | sub-view `lib/sessions.mjs`+`view.mjs` / session-lock `follow.mjs` | ❌ 两份独立实现同一件事 |
| today/退休指纹 hash | pi-auto bash `pi_plan_hash` ↔ TS `todayHash` | ✅ 对拍（且当场抓到过真 bug） |

整改：`inChildProcess` 是**唯一有行为后果**的（子进程替换父会话），优先合并 + 加一条 parity 用例；`agentDir()` 抽到各仓都 import 不到的共享片段不现实，退而求其次：在 `test/parity.test.mjs` 里断言"5 份对同一 env 给出同一路径"。

### 2.3 `pi-file-write-guard` 依赖 read 结果里未承诺的 `details.truncation`

`extensions/write-guard.ts:273-277`：`event.details as { truncation?: { truncated?: unknown } }`（`details` 在扩展契约里是 `unknown`）。缺字段时 `kind` 退化为 `"full"` ⇒ `not_read` 门认为"模型看过全文"⇒ **fail-open**。同一逻辑在 `src/replay.ts:59-62` 复刻了一遍。
契约里能拿到的只有 `read` 的入参（`offset`/`limit`），拿不到"被截断"的事实，所以这不是能完全消除的依赖；但可以改成 fail-closed 方向：`details?.truncation` 完全缺失时按 `"truncated"`（保守）并 debug 提示一次。

### 2.4 `pi-undo` 的"硬撤销"用 `sessionManager.resetLeaf()`，不在扩展契约内

`ctx.sessionManager` 的类型是 `ReadonlySessionManager`（`dist/core/extensions/types.d.ts:178` 的 Pick 里**没有** `resetLeaf`；`resetLeaf` 只在完整 `SessionManager` 上）。`extensions/undo.ts:101` 用 `typeof === "function"` 守卫，缺失时提示 "Hard undo unavailable here" —— 降级是干净的，但这也是 README "栈式撤销可连按回退"里唯一会随宿主收紧而掉功能的分支。建议 README 把该分支标注 best-effort，并把"不可用"从 warning 提为可诊断文案（带上遇到的版本）。

### 2.5 `pi-sessions-index` 硬编码项目会话目录

`build-index.py:36-42`：默认扫 `~/y700-elden/.pi/sessions`、`~/coolapk-desktop-dev/.pi/sessions`。换机/新增项目/删项目都要改代码；且这两个路径是唯一"项目内 sessionDir"知识，别处（`pi-plugins`）没有。整改：默认值从 `~/.pi/agent/settings.json` 的 `sessionDir`/项目设置推导，或退化为"从 `PI_PROJECT_SESSION_DIRS` 或 index 里已出现过的 cwd 反推"。

### 2.6 `web-search` keyring 负结果被永久缓存

`config.ts:93-108`：`keyringCache.set(cacheKey, undefined)` 在 `secret-tool lookup` 失败（缺包/无 session bus/**keyring 被锁**）后也写入，且是进程级 Map ⇒ 一次瞬时失败让整个进程此后再也不查 keyring（只有 `/reload` 能救）。`secret-tool` 调用本身已带 5s timeout（这点是对的，符合"未登录图形会话不跑阻塞 keyring"的规矩）。
整改：只缓存命中值，不缓存 `undefined`；或给负结果 30–60s TTL。

---

## 3. P3：文档 / 轻微不一致

1. `pi-auto/src/state.ts:483` 注释写 "`PI_AUTO_PLAN_FILE > PI_AUTO_AGENT_STATE/plan.json > state/auto/plan.json`"，实现的第三级是 `autoRoot()`（= `PI_AUTO_STATE_DIR`，见 §1.2）。
2. 13 个包的 `peerDependencies` 全是 `>=1.0.0` 或 `*`，没有上限，也没有 capability probe。宿主对扩展是共享模块映射，实际风险可控，但 §1.5/§2.4 这两类"跨包"的 API 值得在 `validate` 里加 import 冒烟（多数包已有 `check` 脚本，补齐即可）。
3. `pi-review-chain` 的 workflow 脚本依赖 `pi-subagents` 的返回体字段（`ok`/`error`/`status`/`structuredOutput`/`outputReference`/`output`，`extensions/pi-review-chain.ts:113-190`）。`!ok` 时会 throw（好），但**字段改名不会报错，只会把 `undefined` 当"没有 findings"** ⇒ 判定悄悄变 OK。建议在脚本里对 `review1.structuredOutput` 的形状做一次断言（缺 `verdict` 就 throw），把"结构化输出缺失"变成失败而不是通过。上游文档写的是"missing structured_output 会让子代理失败"，本条是双保险。
4. 早前审计把 `pi-session-lock` 的 `import { Editor, matchesKey, truncateToWidth } from "@earendil-works/pi-tui"` 判成"吃宿主 TUI 内部符号"——**这个判断过头了**：`docs/extensions.md:164` 与 `docs/tui.md` 明确把 `@earendil-works/pi-tui` 列为扩展可用导入（`visibleWidth`/`truncateToWidth`/`matchesKey`/`Editor` 都在 `dist/index.d.ts` 导出）。它唯一的真实风险是静态 import 在符号消失时会让整个扩展加载失败；建议改成 `try { const tui = await import(...) }` 只包住 follow UI 的注册。

---

## 4. 已核实、不需要动的部分（避免误判）

- **`pi-mailbox` 的投递失败语义**：两阶段认领（`.delivering`）+ 失败放回 + `collectInboxGarbage` 回收（`index.ts:320-400`），是本批里错误处理最完整的一处；`planDelivery` 纯函数可测。
- **`pi-session-lock/core.mjs` 的返回契约**：`claim()`/`peek()` 用 `state: owned|conflict|unknown|off` 枚举 + `reason`，`unknown` 一律 fail-open（宁可少管不锁死人），`release()` 按 `instanceId` 只释放自己的 —— 这是本仓里最适合被别的仓 import 的一份（pi-hub 已这么做）。**唯一缺的是给外部消费者一个版本契约**：`owner.json` 有 `v:1`，但 import 的 API 面（`claim/peek/release/waitForRelease/describeActivity`）无常量导出、无兼容测试。建议 `export const CORE_API_VERSION = 1` 并在 README 列为冻结面。
- **`web-search` 的错误脱敏**：`CurlSpec.redact` + `scrub()` 覆盖所有 throw 路径（`client.ts:163-210`），`pi.exec(shell:false)` 拼参，无 shell 注入面。
- **`pi-file-write-guard` 的逃生设计**：第三次同参放行、位置性 read 解锁 `truncated_write`、`edit` 不进读门 —— README 与代码逐条对得上；`config` 在 `session_start/tree/compact` 重新 load（`extensions/write-guard.ts:114-134`），项目级配置不会因切 cwd 而失效（这点我特意核过）。
- **`context-meter`**：阈值注入走 `observe()`/`claim()` 分离（旧版静默吃阈值的坑已修），窗口不持常量、跟随 `ctx.getContextUsage()`，fail-silent 仅限 `debug()`。
- **`pi-review-chain` 的参数校验**：`validateArgs` 同步纯函数、白名单字段、`task` 4000 字节上限、`output` 拒 NUL；`buildScript` 全部经 `JSON.stringify` 嵌入（不是 shell），有引号用例。
- **`pi-sub-view` 的只读不变量**：唯一写入口 `lib/steer.mjs`，`writeAtomic` 用 `flag:"wx"` + rename，写完复查 `steer-inbox-closed.json` 并删请求 —— 协议细节照抄得很认真，问题只在"上游改动时会不会报错"。
- **`firefox-browser-prompt`**：40 行，只往 `event.systemPromptOptions.sections` 塞一段常量，路径按 `import.meta.url` 现算（软链/npm 都对），文档对 `~/pi-firefox/headed` 这种带外开关也写清了。

---

## 5. 建议的整改顺序（按"静默失效面积 ÷ 改动量"）

1. **信箱目录统一**（§1.1 + §2.1 一起做）：一个 env 名 + 一份契约文档 + 一条跨包投递用例。改动 <100 行，消掉 5 个写方里 3 个的隐患，同时给 §2.1 落真源。
2. **pi-auto 状态根对齐**（§1.2）+ **plan.json 版本/未知键**（§1.3）：两处都在 `src/state.ts` 与 `lib.sh` 的同一屏代码内，加两格 parity 用例即闭环。
3. **把"静默退化"改成"响亮失败"**：§1.4 补丁前置、§1.5 vendor 冒烟、§2.3 truncation 缺失按截断处理、§2.6 keyring 负缓存、§3.3 structuredOutput 断言。都只加判据不改架构。
4. **`pi-sub-view` 的 gate 收进仓**（§1.6）：把已在用的 675 行 gate 从 `.pi/plans/` 搬进 `tests/`，`npm run gate` 接进 `validate`；这一条把"声称"变成"可复跑"。
5. **共享片段收口**（§2.2）：`inChildProcess` 优先生效；其余留注释 + parity 断言。
6. 文档类（§2.4/§2.5/§3.1/§3.4）：一次改完。
