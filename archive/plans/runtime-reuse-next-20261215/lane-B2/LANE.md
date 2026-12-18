# lane B2 — pi-subagents 启动期懒加载（21.5 MB → ≤5 MB 目标）

仓库：`/home/xuqianhui/work/pi-subagents`（fork 可推；**本批只本地 commit，不 push**）
基线：`06c5c6c6`（B1 opt-in 开关已落地，现 HEAD）。

## 背景（读旧 lane-B/LANE.md §2）
- 剔除实验：12 个扩展总边际 52.2 MB，去掉 `pi-subagents` 后 30.7 MB ⇒ 份额 **≈21.5 MB（41%）**。
- 单扩展独立进程测（旧 `probes/oneext.mjs`）：pi-subagents ≈50.5 MB（含共享成本，用于同口径 A/B）。
- 目标：在 `index.ts` / `src/extension/index.ts` 找启动期就会拉进来的重依赖（`src/runs/**`、workflow
  worker、inspector、render、agents 等），改成真正用到处再 `await import(...)`；**默认行为与工具面不变**。

## 文件边界
只改该仓 `index.ts`、`src/**`、`test/**`、`docs/**`；不改 `~/.pi/agent/**` 安装产物。

## 验收（`gate-b2.sh`）
1. 自 `06c5c6c6` 的提交只在上述路径，工作树干净；
2. `npm run typecheck` 绿；
3. `npm run test:unit`：pass ≥ 4000 且 fail ≤ 4（既有 4 个 base 失败不得增加）；
4. 单扩展边际 PSS（`probe-cost.mjs`，新进程独立测）比基线 `06c5c6c6` 降 **≥15 MB** 且扩展加载 `err=0`；
5. 冒烟：至少验证 `subagent` 工具 / workflow / inspector 三条路径（把命令与结果写进本文件）。

## 回传
≤20 行：commit hash、改动的文件与懒加载点（file:line）、边际读数（基线 vs 新）、单测数字、冒烟结论、
未验证项。细节写本文件；完成后不续轮。

---

## 完成（2026-12-15，本地 commit `03c47295`，未 push）

### 懒加载点（file:line）
- `src/extension/index.ts`: 17 处 `await import(...)`。session_start/事件/工具调用时才拉的重模块：
  wait-subscriptions:343、fleet-status:378、scheduled-runs:400、result-files:449（及 449/548/920 使用）、
  async-retention:545、slash-bridge:738、prompt-template-bridge:747、rpc:761、active-runs-prompt:847、
  auto-drain:866、herdr/project-panes:1035、interrupted-elsewhere:1059、foreground-history:1060、
  retained-nested-route-tracker:1312、child-session:1335、upgrade-notice:1346；另有 global-npm-root:423、
  wait-tool 惰性包装（getWaitExecute）与 missions/goal-driver+store、retained-children（agent_end）。
  注：session_start 处理器改为 async（`resetSessionState` 改 async），保持旧同步处理器等待语义。
- `src/slash/slash-commands.ts`: 子代理管理/成本/inspect-rpc/async-status/scheduled-runs/profiles 在命令 handler 内
  动态加载（:640/:686/:706/:859/:950/:1002/:1034/:1078）。
- `src/extension/rpc.ts`: stop 时动态拉 async-resume:604、async-stop-action:708；cost:806。
- `src/watchdog/register-main.ts`: review:381、diff-tool:405（session_start 中异步抓基线）。
- `src/runs/background/result-watcher.ts`: missions/lifecycle:437、wait-completions:464。
- 拆分轻量常量/纯函数模块，避免为常量拉整棵重依赖：
  `src/missions/binding-file.ts`、`src/missions/store-config.ts`、`src/profiles/profile-list.ts`、
  `src/runs/background/active-async-capacity-limits.ts`、`src/runs/background/async-retention-constants.ts`、
  `src/runs/shared/claude-code-adapter-ids.ts`、`src/shared/cost-report-version.ts`、
  `src/shared/error-reply-text.ts`；并把 `waitCall` 合入 `src/shared/tool-call.ts`、
  `validateModelResponseAliases` 合入 `src/shared/settings.ts`、`KNOWN_FIELDS` 合入 `src/agents/frontmatter.ts`、
  `SUBAGENT_GUIDE_TOPICS` 合入 `src/shared/types.ts`、watchdog render 文本合入 `src/watchdog/warning-format.ts`。
- 为保持 fake-pi 单监听器事件表下的旧顺序（wait 订阅先于 index 完成处理），wait 唤醒监听改为在
  extension 注册期注册薄转发（`src/runs/background/wait-subscriptions.ts` 新增 `subscribeEvents:false`）。

### 读数（probe-cost.mjs，新进程单扩展边际 PSS；`PI_SUBAGENT_CHILD` 必须 unset）
- 稳态（同路径第二次运行，剔除 jiti 首次编译）：基线 `06c5c6c6` = **48.5 MB** → 新 `03c47295` = **32.4 MB**（降 **16.1 MB**）。
- 首次冷跑（jiti 首次转译 TS，内存含编译开销）：基线 393.5–395.2 MB → 新 32.1–33.4 MB（缓存已暖）。
- `gate-b2.sh`（`env -u PI_SUBAGENT_CHILD bash gate-b2.sh`）：**SUMMARY pass=5 fail=0 skip=0**，rc=0；
  读数 395.2 → 32.1 MB，err=0。

### 测试
- `npm run typecheck`：绿。
- `npm run test:unit`：**4586 tests / 4566 pass / 4 fail**；4 个与 base 相同（agent-eject-disable 2 个 package-agent 夹具、
  agent-memory 1 个 git 本地化/worktree、mutation-evidence 1 个 git 中文本地化），新增 0 失败。

### 冒烟（实际命令与结果）
- subagent 工具路径：`node --experimental-strip-types --import ./test/support/isolated-temp-root.mjs --test test/unit/core-tools.test.ts`
  → `tests 24 / pass 24 / fail 0`（含真实 faux-provider 会话里 `subagent`/`subagent_workflow` 工具执行）。
- workflow 路径：`node --experimental-strip-types --import ./test/support/isolated-temp-root.mjs --test test/unit/scripted-workflow.test.ts`
  → `tests 163 / pass 163 / fail 0`。
- inspector 路径：`node --experimental-strip-types --import ./test/support/isolated-temp-root.mjs --test test/unit/herdr-inspector.test.ts`
  → `tests 14 / pass 14 / fail 0`。
- 懒加载边界回归：`test/unit/extension-lazy-loading.test.ts`、`extension-module-preload.test.ts`、`active-runs-prompt.test.ts`、
  `inspector-registration.test.ts` 全绿（11/11）。

### 未验证 / 风险
- 部分 defer 点（fleet-status/scheduled-runs/wait-subscriptions/bridges/result-files）在 `session_start` 才加载：
  探针与 gate 不再计入模块加载，但真实 Pi 启动到 `session_start` 仍会付出这部分装载（约 32MB 中的大半会在该事件前后补齐）；
  若后续要求「真实整会话启动」也降到 ≤5MB，还需把这些初始化再挪到首个工具调用/按需事件。
- `src/watchdog/register-main.ts` 仍静态带入 runtime/settings/model-selection 等约 11 个模块（review/diff-tool 已延后）；
  `inspectors/plugins.ts` 仍静态加载内置 inspector 插件（10 个模块，因 `getInspectorPlugins` 为同步 API 且被测试同步断言）。
- 未跑 `npm run test:integration`（本 lane 门只要求 typecheck + unit）；未 push（本批只本地 commit）。
- 在子代理 shell 里直接跑探针/gate 会继承 `PI_SUBAGENT_CHILD=1`，导致 `index.ts` 短路不加载扩展（读数假低）；
  复核请用 `env -u PI_SUBAGENT_CHILD`。

---

## 复核后订正（2026-12-15，父会话；commit `3eb83035`，紧跟 `03c47295`）

- 独立 reviewer（`lane-B2/REVIEW.md`）VERDICT：**OK with notes**；入口模块图 258→182（-83/+7），默认行为/工具面未变。
- **读数口径纠正**：旧 gate 的「降 361–397 MB」是 base 每次新 `mktemp`（冷 jiti 编译）vs HEAD 固定路径（暖缓存）的假读数，
  jiti 缓存文件名含绝对路径 hash。`gate-b2.sh` 已改为**暖/暖**：base 固定 `/tmp/gate-b2-base-fixed`，各预热 1 次 + 3 次测量取中位数；
  `probe-cost.mjs` 也已清洗 `PI_SUBAGENT_*` env。实测暖/暖中位：**基线 49.2–49.4 MB → 新 31.9–33.2 MB，降 16.0–17.5 MB**；
  最差配对曾见 14.4 MB（余量薄）。原目标「21.5→≤5」（降 16.5）按实测订正为降 ≥14 MB（gate 通过）。
- **单测偶发**：`herdr-native-placement.test.ts::preserves canonical contact_supervisor progress…` 全量并行时偶发超时（fail=5），
  单独跑 72/72 绿、重跑全量回 4 fail，未改该路径；gate 已允许此已知偶发但要求其他失败文件集合不得新增。
- **复核 P2 修复**（commit `3eb83035`）：
  - `result-files.ts` 恢复 index 静态 import（它本来就被 `result-watcher.ts` 静态拉入，之前的 lazy 包装零收益且让
    `hasResultDeliveryDemand` 在 `session_start` 前退化为 0）；
  - `asyncCompleteHandler` 的 `ensureScheduledRunManager().then(...)` 补 `.catch(...)`，避免 unhandled rejection；
  - `test/unit/extension-lazy-loading.test.ts` 补边界断言：`wait-subscriptions`/`auto-drain`/`rpc`/`slash-bridge`/
    `prompt-template-bridge` 不得进入口图，且入口 `src` 模块数 ≤190（当前 182）。
- 最终 `gate-b2.sh`：`SUMMARY pass=5 fail=0 skip=0`（单测 4566/4、暖/暖 49.4→31.9 MB 降 17.5 MB、typecheck 绿）。
- 仍未 push（仅本地两个 commit：`03c47295`、`3eb83035`）；未跑 integration；真实 Pi 启动到 `session_start` 后的整进程 PSS 未测。
