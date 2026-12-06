# PLAN: pi-sub-view —— 子代理实时查看的 5 阶段路线（S1 已落地）

> 生成：2026-12-03。上游事实与裁定见 §0；本项目**只做 pi-subagents core 之外**的东西（理由见 §0.3）。

## 0. 上游现状与准入（2026-12-03 现查）

| 事实 | 证据 |
|---|---|
| 「可否跳进某个 agent 的 live view」原样问过，已按 COMPLETED 关闭；实现是 FleetView + 结构化 inspector（overlay） | issue #412（2026-07-08→07-15）；PR #587（below-editor FleetView + inspector） |
| core **明确拒绝**流式跟随：*"keep this request-driven. Do not add a watcher, stream buffer, retained history store, or lifecycle bus."* | issue #1963（closed 2026-09-05） |
| 「operator attach 到 pane 接管」被 owner 判定为 **host-side / adapter 的事**，core 变更需要具体个案 | issue #3264 关闭评论（nicobailon，2026-11-13） |
| 第三方 inspector 插件是**官方缝**：公开注册表 + tmux 内置实现 | issues #2304 / #2718；`docs/extension-api.md` §Inspector |
| 已存在的第三方实现 | `beefsack/pi-subagents-desktop-terminal`（0.1.0，桌面终端开窗）；`ripgrim/ripgrim` → `@ripgrim/pi-subagent-panel`（MIT，in-Pi 面板 + retained runs + 增量 tail，**无 steer**） |
| 贡献硬门槛（VISION.md 即验收政策） | 见 §0.1 |
| 无 CONTRIBUTING.md / PR 模板 / issue 模板；事实规则 = VISION.md + AGENTS.md + CI | 仓库根只有 AGENTS.md（356 B，指 VISION.md）与 `.github/workflows` |
| 外部 PR 受理口径：小而窄的 fix/小 feat 常被合；大 feat 由 owner 自己写 | 近 40 个已合 PR：owner 占 31，外部 9 个全是 `fix(...)`/单点 feat（#3383、#3386、#3370、#3351、#3352、#3344、#3345、#3349、#3380） |
| 我们已有一个合入的上游 PR 做样板 | #3383：149 additions / 9 files / 1 commit，greptile 机器人 review，owner 在其上补 2 个 commit 后 squash 合入 |
| CI 要求（PR 分支必过） | `.github/workflows/test.yml`：node 24；`npm run typecheck` + `npm run lint`（oxlint anti-slop）+ unit（2 shard）+ integration（2 shard），另有 Windows 4 shard、macOS tz 两个 job |

### 0.1 VISION.md 里直接约束本项目的条款（逐条对应）

1. **Compose before inventing**：先指出现有路径。已有：`/subagents-fleet`（roster + 截断 transcript + steer）、`pi --session <child>`（结束后全 TUI）、`status view:"transcript"`（快照）。**现有路径的缺口**：①运行中不能用 `pi --session`（双写者）；②fleet inspector 是每 1.5 s 清屏的 dashboard + 截断 tail（#3385/#3386 就是这条的副作用）；③`transcript` 按 #1963 明令不跟随。⇒ 缺口可陈述，本项目成立。
2. **Scope must earn size**：一个 PR 只证一条不变量；跨 public API / 持久化 / runner 生命周期需 owner 预先批准。
3. **Performance is a product constraint**：TUI refresh / watcher / 文件扫描是 hot path，未测速的改动会被拒；**不许改变父/子已发给模型的 prompt 与 tool 定义顺序**（prompt cache）。
4. **Background work stays visible** 是安全基础设施，不是产品本身 ⇒ 可见性功能有正当性，但加东西要有代价证明。
5. **Hard cutovers**：不留 alias/兼容分支。

### 0.2 因此：提 PR 的唯一形态

- 先开 issue，按 owner 在 #3264 给的三段式：**一条能力 + operator 得到什么 + 为什么 steer/follow-up/intercom/inspector 今天做不到**；
- PR 只含一条不变量、≤ 数百行、带 unit/integration test 与 docs 更新；不太可能被接受的是「新面板/新 TUI 大件」（那是 host-side）。
- 结论：**S1–S5 全部做在 extension 包里，不往 core 提**。只有在发现 core 缝不足（例如 inspector 插件拿不到 child session 的只读路径）时，才提一个窄 PR 补缝。

## 1. 目标与验收

- 目标一句话：给单个 operator 一个**不抢写者、不占 lease、跨进程安全**的子代理实时观察 + 有限发言通道，覆盖运行中与已结束。
- 全局 gate：`.pi/plans/pi-sub-view/gate.sh`（0 = 过 / 1 = 挂 / 77 = 诚实 SKIP）
- 不改动声明：不 fork pi-subagents、不 patch `node_modules`、不写会话文件、不发 `pi.events`。

## 2. 阶段与 lane

| 阶段 | 内容 | 边界（允许改的文件） | 完成判据 |
|---|---|---|---|
| **S1** 只读跟随（**已落地 v0.1**） | tail `session.jsonl`，按 turn/工具/输出渲染，重写检测 | `pi-sub-view/view.mjs`、`pi-sub-session` | gate.sh A1–A7 全绿 |
| **S2** 复用 steer，但与父进程区分（**已落地**） | 只调 `requestAsyncSteer(asyncDir,{message,targetIndex,mode,source:"pi-sub-view"})`；事件里 `subagent.steer.requested.source` 区分来源 | 新增 `view.mjs --send`/交互行、`lib/control.mjs` | ①只对 running 生效（closed inbox 必报错）②`MAX_STEER_MESSAGE_BYTES` 上限生效 ③events.jsonl 中 source 分别是 `pi-sub-view` / 工具 steer（对照实验）④不产生 `pi.events` 跨进程副作用 |
| **S3** 同窗切换多子代理（**最小版已落地**：roster+`n/p` 键切换，alt-screen 面板待定） | roster（run id / agent / state / age）+ 单窗 target 切换（键 `n/p`，切换即 reset+重放）；alt-screen 面板为可选后端 | `view.mjs`、`lib/roster.mjs` | ①roster 与 `subagent status` 的 run id 集合相等（抽样 5 次）②切换后首屏 < 100 ms ③只读不变量仍绿 |
| **S4** 已结束子代理浏览（**已落地为 CLI**：`--finished`，索引面板按 A 路线不做） | 索引 `subagent-artifacts/` + `async-subagent-runs/*/status.json` + 历史 child `session.jsonl`；过滤（父会话/项目/时间）、搜索、预览、导出 | `lib/index.mjs`、`view.mjs` | ①与 `sessidx`/`/subagent-cost` 的 run 清单交叉同集合 ②1000+ 条索引构建 < 200 ms ③只读 |
| **S5** 交互细化 | 工具块折叠（已有 `--full`）、搜索高亮、edit 的 diff 渲染、复制、跳 REPORT 产物、头栏 token/cost、三后端（tmux / ptyxis / desktop-terminal） | 上述 + `lib/backends/*` | 每条交互一个 headless 可断言用例（渲染输出断言），无 hot-path 回归 |

依赖：S2 依赖 S1 的 target 解析；S3 依赖 S2 的 roster；S4 独立可并行；S5 逐条独立。

## 3. 资源与纪律

- 只读：`open(path,'r')`；gate A2 静态禁止 `writeFile|appendFile|open(...,'w'/'a'/'r+')|rm|rename` 出现在 viewer 路径里（S2 的 control inbox 写入是**唯一例外**，且写的是 pi-subagents 的 control 目录，不是会话）。
- 长跑用 `timeout -k`；GUI 后端只在用户显式开关时开窗（默认前台/tmux）。
- 与上游的关系：升级 pi-subagents 后跑 `gate.sh` 复核（`steps[0].sessionFile`、`status.json` 字段、`requestAsyncSteer` 签名都是外部契约，漂移即红）。

## 4. 复用/跟随评估（2026-12-03 现查，结论：没有一个能当底座）

| 候选 | 事实 | 能否复用 |
|---|---|---|
| `ripgrim/ripgrim` → `pi/extensions/subagent-panel` | MIT；`"private": true`，**npm E404 未发布**；靠 `pi install git:github.com/ripgrim/ripgrim` 装整仓 11 个扩展；从 4 个兄弟模块相对导入（`runtime/src/incremental-jsonl.ts`、`attachment-ux`、`pierre-diff-request`、`tool-path-header`）；同仓还维护 `subagents-ui`＝pi-subagents 的**行为 fork**；752 行，形态 = in-Pi overlay：自己 tail `events.jsonl` 渲染 + **spawn 官方 `inspector-runner` 子进程并往 stdin 写命令**（所以它有 steer，但 source 恒为 `inspector-runner`） | 只能借算法与范式，不能当依赖：分发不可控（私包+整仓）、契约是内部临时目录 |
| `beefsack/pi-subagents-desktop-terminal` | MIT，3 个源文件，`index.ts` 2781 B；**只是 launcher**：把 pi-subagents 给的 `launch.executable/argv` 丢进桌面终端窗口，自己不渲染；0★，创建与最后 push 同为 2026-11-17；npm E404 | S5 的 desktop-terminal 后端可按它的 `InspectorPlugin` 形状自写（20 行级） |
| `tintinweb/pi-subagents` | MIT，1521★/368 forks/115 open issues；**另一套 subagent 系统**（不是本插件的 fork），FleetView→`Enter`→live overlay + overlay 内 steer | 只借交互范式（消息指示条、fold、`[diff]/[reveal]`） |
| 上游 `pi-subagents` 自身 | `/subagents-fleet`：1.5 s 清屏 dashboard + 截断 tail + steer；`pi --session <child>`：结束后才安全 | 不可替代运行中场景 |

**三条硬阻塞（决定不能"跟随"）**：①in-Pi overlay 在父 turn 进行中、父进程 headless（`pi -p`）或父会话已退出/在别的进程时都用不了——正是 #412 的原始痛点；②私包 + 个人 monorepo + 自维护 fork ⇒ 升级/安全边界不在我们手里；③它们的读取面是 `events.jsonl`（包装事件 + 子事件混合），我们要的是 `session.jsonl` 的结构保真。

**仍然采纳的部分（不新增依赖）**：
- 算法：`incremental-jsonl` 的 `carry`/`fileIdentity` 重置/`maxLineBytes` 丢弃/畸形行隔离（我们的 S1 已等价实现，按其口径补齐边界）；
- 后端形状：`InspectorPlugin`（`available/owns/open/status/close` + `launch.executable/argv`）——S5 三后端统一按这个形状；
- 交互范式：overlay 内 steer 的三段式（draft / queued / delivered 回执）、new-messages 指示条、edit 的 `[diff]/[reveal]`。

## 5. 待定决策

1. **打包名**：`pi-sub-view`（npm 查可用性待做）；`package.json` 需 `pi.extensions` + `keywords:["pi-package"]` + peerDeps（`pi-coding-agent` / `pi-tui` / `pi-subagents`）。
2. **S3/S4 边界**：S4 的"已结束浏览"是否退化为 `pi-sub-view --list-finished` CLI（不自建索引面板），把 in-Pi 浏览留给 `/subagents-fleet` + ripgrim 面板。
3. **可选实验（1 小时）**：临时 `--agent-dir` 装 ripgrim 整仓，跑一次 3 并行 lane，量三个指标：父 turn 进行中能否打开（预期不能）、200/565 KB 首屏时间、能否只启用单个扩展。若三个都通，S3/S4 改为跟随 + 给其上游提 steer 来源补丁。

## 6. 落地记录（2026-12-03）

- S2：`lib/steer.mjs` 按上游 control channel 契约写 `steer-requests/`；**E2E 实测**（真实 async worker）：
  `status.json.steering.recent[0] = {source:"pi-sub-view", targets:[{state:"delivered", routedAt, deliveredAt}]}`，
  子会话里出现该消息；`--receipts` 依次打印 `queued → delivered → 已送达`。
- S3 最小版：`--roster` + 面板内 `n/p`（切 target、reset 偏移、重放）+ `s`（发 steer）；pty 注入实测通过。
- S4：`--finished [N]`（依据 status.json 终态或文件静默 > 60s），`--json` 可脚本化。
- 门禁：`gate.sh` A1–A7 + B1–B6 全绿（B2 用 **pi-subagents 自己的 `consumeSteerRequestsFromDir`** 读回我们的请求作为协议证明）。
- 未做：alt-screen 双栏面板（A 路线刻意跳过）、S5 交互细化。

## 7. 落地记录 R2（2026-12-04 06:0x，2 lane worker + 父代理复核/自测/NC/打包）

| 项 | 结论 | 证据 |
|---|---|---|
| **S5-1 `--search <pat> [-i]`** | 命中行整行高亮（彩色黄底 / `--no-color` 用 `>> ` 前缀），`--once` 末尾 `matches: N lines`；空正则与非法正则清晰报错 exit 1 | gate **A8**（命中 1 / 反向 0 / 空与非法各 exit 1） |
| **S5-2 edit diff** | `edit`/`multi_edit`/参数含 oldText+newText ⇒ `▸ edit` 摘要后再逐对行级 diff（Uint32Array LCS，>1e6 格退整块替换），±2 行上下文、`⋯ N lines` | gate **A9**（`-` 旧行/`+` 新行 + old==new 无 `+` 行） |
| **S5-3 `--header`** | 粘性头栏 `▸ run id8 · agent · model · N 轮/M 工具 · tok · $cost · state`；`n/p` 切换后重印；默认关闭 | gate **A10**（含默认无头栏反向控制） |
| **S5-4 `--no-diff`** | 父代理补的逃生门：关 diff 后输出与 0.3.0 **逐字节一致** | 真实最大子会话 `cmp` 相同；gate **A11** |
| **打包** | `package.json`（pi-sub-view 0.4.0、bin、files 白名单、engines ≥20、MIT）+ `LICENSE`；`npm pack --dry-run` = 7 文件 16.4 KB；不写 `pi.extensions`（纯 CLI，非 pi 扩展） | gate **C1** |
| **判别力自证（父代理做）** | A8 恒计数 1 ⇒ FAIL；A9 editPairs 空 ⇒ FAIL；A10 头栏无条件打印 ⇒ FAIL；A11 去 `--noDiff` 守卫 ⇒ FAIL；C1 包名改坏 ⇒ FAIL。**5/5 均能红**，还原后 sha 一致 | `/tmp/nc-*` 临时改+复原，`sha256sum` 复核 |
| **默认输出口径** | 唯一默认增量 = edit 类 toolCall 后多出的 diff 行（纯新增，摘要行保留）；其它 entry 逐字节不变 | 真实会话 `diff` 仅 2 行新增 |
| **git** | `git init -b main`（此前本项目无仓，与 README「目录即入口=独立工作区」不符）→ 推 `github.com/xiaquwan1001/pi-sub-view` | 见收尾 |

**未做 / 留给下一轮**
- npm 发布：`npm whoami` **E401 未登录**（凭据类 ⇒ 用户干预）；`npm view pi-sub-view` = 404 说明名字可用。
- alt-screen 双栏面板（A 路线仍刻意跳过）、S5 其余交互（复制、跳 REPORT 产物、搜索跳转下一处）、
  `lib/backends/*`（tmux/ptyxis/desktop-terminal）——**窗口后端在无人值守轮不碰**（全局规则 16：禁在用户 `:0` 建窗），
  需在有 vscreen/tmux 上下文的轮次做。
- 打包后 `bin` 冒烟只验了「脱离 cwd 可跑」；真 `npm i -g` 端到端留给发布轮。

**R2 追加（父代理复核时发现并修）**
- `--header` 原先在 `--once` **开头**打印 ⇒ 恒为 `0 轮/0 工具/0 tok`（真实会话 27 轮也不显示）。修法：`--once` 改为渲染完在末尾打（实测 `27 轮/43 工具 · 1.47M tok · $0.2198`）；跟随模式仍在开头打，但**零值字段不再输出**（避免「0 轮」谎言）。
- 复核方式：真实最大子会话 `e8df42dc` 对拍 + gate A10/A11 重跑全绿。

## 8. S6 契约：终端 inspector 后端（2026-12-05）

上游事实（`~/.pi/agent/npm/node_modules/pi-subagents/docs/extension-api.md` §Register an external inspector，0.90.0）：
`InspectorPlugin = { name, available(ctx), owns(ctx), open(ctx, launch, params), status?, close? }`；
`InspectorTarget = { runId, asyncDir, index?, status:{cwd?,state,steps?} }`；
`InspectorLaunch = { executable, argv, displayCommand, mission?, allowSteer, allowStop, sessionRoots }`；
注册走同步事件 `pi-subagents:inspector-register:v1`，request = `{version:1, plugin}`，回填 `request.result`。
内置顺序 herdr → ghostty → tmux → 外注册，同名/内置名拒绝；外部 provider 的失败**不**回退到别的 provider。

缺口：本机只有 ptyxis（无 tmux 会话时 `/subagents-fleet` 的 Enter/H 报 `No inspector plugin is available`）。

### 8.1 文件边界

| 文件 | 内容 |
|---|---|
| `lib/terminal.mjs`（新） | 纯规划：`detectTerminal` / `planTerminalLaunch` / `shellQuote` / `formatCommand`，**绝不 spawn** |
| `lib/inspector-plugin.mjs`（新） | `createViewerInspectorPlugin(deps)`：available/owns/open；open 才 spawn（detached、stdio ignore、15 s 超时、尊重 ctx.signal） |
| `extensions/inspector.js`（新） | pi 扩展：`session_start` 发注册事件；无 pi-subagents 时静默；dispose 幂等 |
| `test/terminal.test.mjs`、`test/inspector-plugin.test.mjs`（新） | `node --test`，零 spawn（用假 hasBinary/spawn） |

### 8.2 API（gate D 按此断言）

```js
// lib/terminal.mjs
export function shellQuote(s)            // POSIX: 安全字符原样，否则单引号包裹（内部 ' → '\''）
export function formatCommand(argv)      // argv.map(shellQuote).join(" ")
export function detectTerminal(env, { hasBinary, platform } = {}) // → {id, bin} | undefined；按内置顺序
export function planTerminalLaunch({ env, command, hasBinary, platform, cwd, title })
// → { available:true, terminal, argv, displayCommand } 或 { available:false, reason }
//   command = { executable, argv }; GUI 终端要求 env.WAYLAND_DISPLAY 或 env.DISPLAY 非空；无 GUI 会话 ⇒ available:false

// lib/inspector-plugin.mjs
export function createViewerInspectorPlugin(deps = {}) // deps: { env, platform, hasBinary, spawn, cwd, now }
// plugin.name === "pi-sub-view"; owns() === false; 无 status/close
// open(ctx, launch, params):
//   默认 command = { executable: launch.executable, argv: launch.argv }   ← 协议保真（steer/stop 仍在）
//   env.PI_SUB_VIEW_INSPECTOR === "viewer" ⇒ command = { executable: process.execPath,
//       argv: [<view.mjs>, "--file", <ctx.target.status.steps[index??0].sessionFile>] }，缺 sessionFile ⇒ isError
//   返回值形状与内置一致：{ content:[{type:"text",text}], details:{ mode:"management", results:[] } }
```

终端优先级（都按 `argv` 数组拼、不经 shell）：ptyxis(`--tab -- <cmd>`，标题 `sub:<runId8>`) → gnome-terminal(`--tab --`) →
kgx(`--tab --`) → kitty(`--title <t>`) → foot → wezterm(`start --`) → alacritty(`-e`) → konsole(`--new-tab -e`) →
xfce4-terminal(`--tab -x <cmd字符串>`) → x-terminal-emulator(`-e`)。未命中 ⇒ `available:false, reason:"no supported terminal emulator"`。

### 8.3 验收

- gate **D1** 规划真值表（ptyxis/gnome/kitty/无 GUI/无二进制/wezterm-alacritty 各一条 + `--` 后 argv 逐字保真）
- gate **D2** 注册协议（假 bus 实现上游校验：名称正则、必需方法、request.version===1；两次注册/dispose 后重注册）
- gate **D3** 零 spawn（available/plan 调用 100 次，spawn 计数必须为 0）
- gate **D4** `PI_SUB_VIEW_INSPECTOR=viewer` 用 steps[i].sessionFile；缺字段 ⇒ isError 且 spawn 0 次
- gate **D5** 本机真实探测：`available` 在无 DISPLAY 的 gate 进程里必须为 **false**（诚实 SKIP 不适用：这条是硬断言）
- 现场窗口（真开 ptyxis 标签）**不在无人值守轮做**（规则 16），留给用户在 `Fleet → Enter` 时验证。

### 8.4 安装形态

零运行时依赖：扩展**直接发事件**（不 import `pi-subagents/inspectors`），所以本机开发态只需
`ln -s ~/pi-plugins/pi-sub-view ~/.pi/agent/extensions/pi-sub-view`（pi 跟随软链加载 `.js` 扩展）；
npm 形态加 `package.json` 的 `pi.extensions: ["./extensions/inspector.js"]`，`files` 追加 `extensions`。

### 8.5 落地记录 S6（2026-12-05，1 lane worker + 父代理 gate/NC + 独立 reviewer）

| 项 | 结论 | 证据 |
|---|---|---|
| `lib/terminal.mjs` | 纯规划：`shellQuote/formatCommand/detectTerminal/planTerminalLaunch`，`terminal={id,bin}` + `argv`（不含终端自身二进制）+ `displayCommand`（含）；GUI 会话判定 `WAYLAND_DISPLAY`/`DISPLAY` | gate **D1**（ptyxis/gnome/kitty/wezterm/alacritty/headless/no-binary + `--` 后 argv 逐字保真 + 引号）+ `npm test` 18 条 |
| `lib/inspector-plugin.mjs` | `createViewerInspectorPlugin`：`name:"pi-sub-view"`、`owns()=false`、无 status/close；available/plan 零 spawn；open 才 detached spawn（15 s 超时 + `ctx.signal` kill） | gate **D3**（200 次探测 0 spawn）、**D4**（默认保真 launch.argv / viewer 用 `steps[index].sessionFile` / 缺字段 isError 且不 spawn） |
| `extensions/inspector.js` | `session_start` 发 `pi-subagents:inspector-register:v1`（不 import 上游）；无监听时静默；ok:false 只 warn；dispose 幂等、可重复注册 | gate **D2**（假 bus 复刻上游校验：版本/名称正则/必需方法/重名/dispose 后重注册） |
| 本机探测 | 无 DISPLAY ⇒ `available=false`（gate 进程即此态） | gate **D5** |
| 判别力自证（NC） | D1 去 `--tab` / D2 事件名改 v2 / D3 available 无条件 spawn / D4 argv 反转 / D5 available 恒 true ⇒ **5/5 都能红**，还原后 sha 一致 | `/tmp/nc_s6.py`（先修了 NC 自身两处假阴性：注释串被替换、假 bus 不分事件名） |
| 打包 | 0.5.0；`pi.extensions=["./extensions/inspector.js"]`；`files` 加 `extensions/`；`npm test` | gate **C1**（10 文件） |
| 现场窗口 | **未在无人值守轮真开窗**（规则 16），`Fleet → Enter → H` 留给用户在图形会话里验 | 本机开发态软链 `~/.pi/agent/extensions/pi-sub-view` |
| 发布 | `npm view pi-sub-view versions` 已有 0.4.0；0.5.0 **未发**：`npm-pub whoami` keyring 锁（凭据类 ⇒ 用户干预） | — |

**R3 追加（S6 独立 reviewer 复核后，父代理修的 5 个 P2；详见同目录 `REVIEW-S6.md`）**
- F1 `params.focus` 被忽略 ⇒ `open` 现在显式读它，回执分 `Focus requested` / `cannot guarantee focus`（tab 类终端方言抢焦点，不假装能控制）。
- F2 超时/kill 零覆盖且不可注入 ⇒ `deps.timeoutMs` + gate **D6**（假 spawn 永不 emit ⇒ 20 ms 后 kill 1 次 + `timed out`）；顺手堵上「检查 aborted 与 addEventListener 之间」的取消窗口。
- F3 `defaultHasBinary` 读宿主 `process.env.PATH` ⇒ 改为 `defaultHasBinary(bin, env)`，PATH 取传入 env；`npm test` 新增临时目录 PATH 用例（NC：改回宿主 PATH ⇒ 1 fail）。
- F4 viewer 模式在 compiled/bun pi 下会把 `view.mjs` 当 prompt 传给 `pi` ⇒ 新增 `nodeExecutable(launch)`（优先 `launch.executable` 里的 node，否则 `process.execPath` 必须是 node，都不满足就 isError）；gate D6 + 单测断言终端 argv 里是 repo 的 node。
- 结果：gate **D1–D6 全绿**，`npm test` 22/22；D6 的 NC（删 kill）能红。

## 9. 落地记录 R3：1.0.0 重写（2026-12-06，in-session 浮层）

用户裁定：旧版「另开终端 + 手写 ANSI」可读性差、交互几乎没有，且**不要单独弹窗**；
要求复用 `pi-session-lock` 的「只读跟随 + 文件通道发言」思路，且**不改 pi-subagents**。

| 项 | 结论 |
|---|---|
| 删除 | `view.mjs`（CLI + bin）、`lib/terminal.mjs`、`lib/inspector-plugin.mjs`（Fleet 终端后端）、`lib/subview-command.mjs`、`extensions/inspector.js`、对应 3 个测试；tag `legacy-cli-0.7.0` |
| 新读法 | `lib/follow.mjs`（与 pi-session-lock/follow.mjs 同口径：`(ino,size)` 判重扫、只吃完整行、只还原当前分支） |
| 新渲染 | `lib/transcript.mjs`：`sessionEntryToContextMessages` + pi 自己的 `*MessageComponent` / `ToolExecutionComponent`，逐条对照 `renderSessionItems`；`lib/tools.mjs` 深路径取内置工具渲染器（失败降级） |
| 新入口 | `extensions/subview.js` 的 `/sub-view [list|all|@N|runId]` → `ctx.ui.custom({overlay:true})`（当前会话内） |
| 交互 | ↑↓/PgUp/PgDn/g/G 滚动、n/p 切兄弟、e 展开、s 原生 `Input` 走 steer 通道并轮询回执、r 重载、q 关闭 |
| 验收 | gate 重写：A1 语法 / A2 只读不变量 / A3 无 spawn / B1 40 条单测 / B2 原生渲染冒烟（含反向断言旧 `▸`/`⎿` 标记不出现）/ C1 打包面 → **0 FAIL / 0 SKIP** |
| 附带 | `~/.pi/agent/bin/pi-sub-view` 软链删除、`pi-sub-session` 去掉 `--live/--live-window`、registry.tsv 行更新后 `build.py --write` |
| 未做 | npm 发布（凭据）；Fleet `Enter`/`H` 不再有我们的外注册终端后端（改为 `/sub-view`） |
