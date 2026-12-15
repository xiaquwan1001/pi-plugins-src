# lane B2 — 独立复核（reviewer，产出方之外）

复核对象：`/home/xuqianhui/work/pi-subagents` commit `03c47295`（相对 `06c5c6c6`，本地未 push）。
复核方式：只读源码 + 独立重跑 gate/探针/冒烟，未改任何源码或脚本。

## Verdict

**OK with notes（可本地合并；无阻塞源码缺陷）。**
核心结论成立：改动只在 `src/**`（38 文件，无 test/docs/index.ts 变更），静态入口图从 **258** 个 `src` 模块降到 **182**
（独立用 `registerHooks` 扫 `index.ts` 导入图：drop 83 / add 7 个拆分常量模块）；默认行为与工具面未变；
稳态单扩展边际 PSS 由 ~49.7 MB 降到 ~32.9 MB（降 **≈16.8 MB**，均值过线，最差配对 14.4 MB 略低于 15；
见下文「读数口径」）。gate 打印的「降 361–397 MB」主要是 **base 冷 / HEAD 暖的 jiti 编译缓存不对称**，不能当降幅读数。

## 独立复跑读数

### 1) gate-b2.sh（`env -u PI_SUBAGENT_CHILD -u PI_SUBAGENT_DEPTH -u PI_SUBAGENT_PARENT_SESSION -u PI_FABRIC_DEPTH -u PI_FABRIC_AGENT_NAME -u PI_ASYNC_NATIVE_RUNNER bash gate-b2.sh`）

- 第 1 次（修复前的 `grep` 脚本，10:23 结束）：
  `PASS 改动域 / PASS 工作树干净 / PASS typecheck / FAIL 单测异常 pass=4565 fail=5 rc=1 / PASS 边际 PSS 基线=393.8MB → 新=32.4MB（降 361.4 MB）` → `SUMMARY pass=4 fail=1 skip=0`，rc=1。
  5 个失败 = base 4 个 + **多出的 1 个**：`test/unit/herdr-native-placement.test.ts` 的
  `preserves canonical contact_supervisor progress and structured-interview semantics`。
- 第 2 次（修复 `grep -a` 后的脚本，父会话提示的口径）：
  `PASS 改动域 / PASS 工作树干净 / PASS typecheck / PASS 单测 pass=4566 fail=4（rc=1） / PASS 边际 PSS 基线=426.7MB → 新=29.7MB`
  → **SUMMARY pass=5 fail=0 skip=0，rc=0**。
- 4 个 base 失败在两次中一致：`agent-eject-disable` 2 个（package agent 夹具）、`agent-memory` 1 个（git root/worktree）、
  `mutation-evidence` 1 个（git 中文本地化）：`test at ...agent-eject-disable.test.ts:104/208`、`agent-memory.test.ts:383`、`mutation-evidence.test.ts:113`。

### 2) herdr-native-placement 偶发失败独立确认

- 单独跑该文件 2 次（同一 `env -u ...` 前缀）：
  run1 `tests 72 / pass 72 / fail 0`；run2 `tests 72 / pass 72 / fail 0`。
- 全量 `npm run test:unit` 第 2 次：4566 pass / 4 fail（该文件全绿）。
- 该测试用固定 `setTimeout(30/10ms)` 等真实 unix socket 帧（`herdr-native-placement.test.ts:357-359`），
  全量并行饱和时易超时；其导入路径（`extension/herdr-pi-bridge.ts`、`runs/shared/herdr-*`）本 diff **一个文件都没改**
  （唯一相邻改动是 `shared/utils.ts` 把 `ERROR_REPLY_TEXT_SEPARATOR` 换到新常量模块，值相同）。
- 结论：**是既有的时序偶发，与本 commit 无因果关系**；但 gate 判定「fail≤4」在此偶发下会随机翻红（见 Finding 1）。

### 3) 三路径冒烟（本人独立命令，`env -u` 前缀同上，`cd /home/xuqianhui/work/pi-subagents`）

| 路径 | 命令 | 读数 |
|---|---|---|
| subagent 工具 | `node --experimental-strip-types --import ./test/support/isolated-temp-root.mjs --test test/unit/core-tools.test.ts` | tests 24 / pass 24 / fail 0（含 faux-provider 会话里 `subagent`、`subagent_workflow` 实际执行） |
| workflow | `node ... --test test/unit/scripted-workflow.test.ts` | tests 163 / pass 163 / fail 0 |
| inspector | `node ... --test test/unit/herdr-inspector.test.ts test/unit/inspector-registration.test.ts` | tests 22 / pass 22 / fail 0 |
| 懒加载边界 | `node ... --test test/unit/extension-lazy-loading.test.ts test/unit/extension-module-preload.test.ts test/unit/active-runs-prompt.test.ts` | tests 3 / pass 3 / fail 0 |

### 4) 入口静态图扫描（自写 `registerHooks` 脚本，非复用仓内测试）

`await import("index.ts")` 时加载的 `src/**` 文件：
- base `06c5c6c6`：**258**；HEAD `03c47295`：**182**（-83 / +7）。
- 确认未再静态加载：`runs/background/{wait-subscriptions,scheduled-runs,auto-drain,interrupted-elsewhere,retained-nested-route-tracker,retained-children,wait-tool,async-retention}.ts`、`extension/{rpc,active-runs-prompt,upgrade-notice,subagent-guide}.ts`、`slash/{slash-bridge,prompt-template-bridge,subagent-cost,subagents-admin}.ts`、`tui/fleet-status.ts`、`tui/fleet.ts`、`watchdog/{review,diff-tool}.ts`、`runs/foreground/{foreground-history,subagent-executor}.ts`、`missions/{store,lifecycle,goal-driver,actions}.ts`、`profiles/profiles.ts`、`inspectors/herdr/project-panes.ts`。

### 5) 读数口径（PSS，`probe-cost.mjs`，每行独立新进程、`err=0`、`n=1`）

| 场景 | HEAD `03c47295` | BASE `06c5c6c6` | Δ |
|---|---|---|---|
| gate 口径（base 在每次新 `mktemp` 路径 / HEAD 固定路径） | 29.7–32.4 MB | 393.8–426.7 MB | 361–397 MB（**失真**） |
| 暖/暖 稳态（base 固定在 `/tmp/rev2-base-fixed` 跑第 2–4 次；HEAD 第 1–3 次） | 31.7 / 32.7 / 34.3 MB | 48.7 / 49.6 / 50.8 MB | 均值 **16.8 MB**；逐配对 14.4–18.9 MB |
| 冷/冷（各自新 `mktemp` 路径，含 jiti 首编） | 388.4 MB | 393.5 MB | 5.1 MB（噪声级） |

- 机制：jiti fs 缓存文件名含 **绝对路径 hash**（`getCache()`：`utils_hash(t.filename)`，`node_modules/jiti/dist/jiti.cjs`）；
  gate 给 base 每次新建 `mktemp -d`，所以 base 永远 cache miss（+~350 MB 转译内存），HEAD 在固定路径永远 cache hit。
- `probe-cost.mjs` **并没有清洗 `PI_SUBAGENT_*`**（工单里「probe 已清洗」的说法不成立）：`PI_SUBAGENT_CHILD=1` 时
  `index.ts:8` 让 `registerExtension=undefined`，两侧读数都接近 0，gate 会以 `b-n < 15` 判 FAIL（fail-closed，但读数无意义）。

## Findings

- **Finding 1 (P1，gate 方法学，非 commit 缺陷)**：`gate-b2.sh` 第 4 项比较的是「base 冷编译 vs HEAD 暖缓存」，
  打印的 361–397 MB 不是真实降幅；且单测门槛 `fail ≤ 4` 会被 `herdr-native-placement` 既有 10ms/30ms socket 时序偶发随机翻红。
  最小修法：gate 里 base 也解包到**固定路径**（如 `/tmp/gate-b2-base`，跑两次取第二次）再比 `b-n`；单测判定接受 4+1 个既有偶发
  （如把 `herdr-native-placement.test.ts` 的 `preserves canonical contact_supervisor progress…` 列入已知偶发，或单独重跑该文件复核）。
  修正后读数应为 ~49.7 → ~32.9 MB（Δ均值 16.8 MB；最差配对 14.4 MB，余量仅 ~1–2 MB，建议在 LANE 里写明余量很薄）。
- **Finding 2 (P2，claim 精度)**：`src/extension/index.ts:449` 的 `getResultFiles` / `:938` 的 `resultFilesModule?.resultFilePath`
  实际不产生收益——`src/runs/background/result-watcher.ts:25` 仍静态 import `./result-files.ts`，边界扫描里
  `runs/background/result-files.ts` 在 HEAD 入口图内。同时 `hasResultDeliveryDemand`（`:453`）的
  `resultFilesModule?.missionObserverResultCandidateFiles(...).length ?? 0` 在 `session_start` 之前会退化成 0（旧代码会扫盘）。
  最小修法：把 `missionObserverResultCandidateFiles`/`resultFilePath`/`cleanupResultIndexes` 改回 `index.ts` 的静态 import
  （或直接删掉这处 lazy 包装与 `?.`），语义恢复且零成本。
- **Finding 3 (P2，测试缺口)**：本 commit 新增 17 处动态 import 与 8 个拆分模块，但 **没有改任何测试**；
  现有 `test/unit/extension-lazy-loading.test.ts` 只断言 `subagent-executor.ts`/`tui/fleet.ts` 不在入口图内，
  重加 `scheduled-runs`/`wait-subscriptions`/`rpc.ts` 等静态 import 不会被任何测试拦住。
  最小修法：在该测试里补断言/上界（如 `wait-subscriptions.ts`、`scheduled-runs.ts`、`slash-bridge.ts`、`prompt-template-bridge.ts`、`watchdog/review.ts`、`auto-drain.ts` 不得在 `await import(index)` 后出现；或 `loaded.size <= 190`）。
- **Finding 4 (P2，行为细节，已被测试覆盖)**：`pi.on("session_start", async ...)`（`index.ts:1290`）把原来的同步初始化
  改成异步；Pi 侧 `runner.emit` 会 `await handler(...)`（`dist/core/extensions/runner.js:828-853`），所以宿主语义一致；
  但任何不 await 就在同一 tick 断言状态的第三方/测试调用方会看到半个初始化。同理 `rpcBridge`/`slashBridge`/`promptTemplateBridge`
  的注册时机从「扩展加载」挪到「session_start」，若宿主从不发 `session_start`，这三条桥不再注册。
  另 `asyncCompleteHandler`（`:939`）把 `handleAsyncCompletion` 改成 `void ensureScheduledRunManager().then(...)`：
  抛错会变 unhandled rejection（旧为同步抛出），且顺序移到 `refreshResultDelivery()` 之后。建议 `.catch(...)` 并加一行注释说明顺序可接受。
- **Finding 5 (P2，残留成本/披露)**：`session_start` 里仍会 `await Promise.all([ensureBridges(), createFleetStatus(), getResultFiles()])`
  + `ensureScheduledRunManager()` + `getWaitSubscriptionManager()`（`index.ts:1294-1296/1083`），即真实 Pi 启动到 `session_start`
  仍会补齐约 32 MB 中的大半；入口图里仍有 `inspectors/*`（9）、`watchdog/*`（13，含 `model-selection`、`lsp-diagnostics`）、
  `workflows/*`（16）、`runs/*`（63）。LANE.md「未验证/风险」已如实披露，仅建议把「探针只测扩展加载、不含 session_start」写进验收口径，避免误读为「真实整会话启动 ≤5 MB」。
- **Finding 6 (P2，文档)**：拆分出的 8 个常量模块（`missions/binding-file.ts`、`missions/store-config.ts`、`profiles/profile-list.ts`、
  `runs/background/{active-async-capacity-limits,async-retention-constants}.ts`、`runs/shared/claude-code-adapter-ids.ts`、
  `shared/{cost-report-version,error-reply-text}.ts`）都做了原模块 re-export、值逐一核对一致，无重复定义漂移；
  `fleetViewPlacement` 内联（`index.ts:278`）与旧 `resolveFleetViewPlacement`（`tui/fleet-status.ts:107`）等价（`"aboveEditor"` 以外都取 `"belowEditor"`）。
  只是 `shared/types.ts` 现在承载 `ADMIN_MESSAGE_TYPE`/`SUBAGENT_GUIDE_TOPICS`，属于常量「搬家」，未同步更新 docs（本 lane 不强制，仅记录）。

## 已核对为「正确」的部分

- 改动域：`git diff --name-only 06c5c6c6..HEAD` 38 个文件全部在 `src/`；工作树干净；`HEAD=03c47295d60db440cb77087bf5f45cfa49d93928`，仅 1 个提交。
- 默认行为：所有拆分模块均为 re-export/搬运，常量值逐一比对一致（`validateMissionStoreConfig`、`KNOWN_FIELDS`、`SUBAGENT_GUIDE_TOPICS`、
  `validateModelResponseAliases`、`waitCall/waitForRunText`、`ERROR_REPLY_TEXT_SEPARATOR`、`MISSION_BINDING_FILE`、
  `SUBAGENT_COST_REPORT_VERSION`、`CLAUDE_CODE_*_ID`、`ASYNC_RETENTION_DELAY_MS`、`MIN/MAX_ABANDONED_SLOT_RELEASE_AFTER_MS`、
  watchdog 渲染文本）：内容等价。
- 懒加载：`wait-subscriptions.ts` 新增 `subscribeEvents?: boolean`（`:62/:389`），默认 `true` 行为不变；index 侧
  `waitWakeUnsubscribes`（`:347-358`）在注册期就按原顺序挂 6 个转发器，`session_start` 已 await 创建 manager，故 `session_start`
  之后走同步 `reconcile()` 路径，只有 `session_start` 之前的事件才会异步加载（旧行为一致，仅首个事件顺序略松）。
- `index.ts:435` 的 `const lookupSignal = discoveryLookup.signal` 抓取修复避免了 import 之后读到被替换的 signal，语义安全。
- `rpc.ts` 的 `stopAsyncRun` 改为 async 后唯一调用点 `:796` 是 `return stopAsyncRun(...)`（在 async `handleRequest` 内），无需再加 await。
- typecheck 绿；单测 4566/4（4 个与 base 一致）；gate 修复后 SUMMARY pass=5 fail=0。

## 未验证

- `npm run test:integration`（本 lane 门未要求）。
- 真实 Pi 交互式启动到 `session_start` 之后的整进程 PSS（探针只测扩展加载阶段；Finding 5）。
- 不 await `session_start` 处理器的第三方宿主兼容性（Finding 4，纯静态推断，Pi 自身已确认 await）。
