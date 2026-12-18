# S6 只读复核（终端 inspector 后端）— 2026-12-05

复核人：reviewer 子代理。只读仓库 + 独立重跑 gate；未看 worker 会话/回报；未改仓库文件（本文件除外）、未 commit、未开 GUI 窗口。

## 1. 独立重跑 gate

`cd /home/xuqianhui/pi-plugins && timeout -k 10 400 bash .pi/plans/pi-sub-view/gate.sh`

- **EXIT=0**，`gate: 0 FAIL / 0 SKIP（全绿）`
- D1 plan-truth-table PASS
- D2 register-protocol PASS
- D3 no-spawn-on-probe PASS
- D4 open-command PASS
- D5 host-probe PASS（headless, available=false）
- A1–A11 / B1–B6 / C1 亦全 PASS（A4 35ms / 200KB）

另外独立跑 `npm test`（`node --test test/*.test.mjs`）：**18/18 pass**。

## 2. 契约逐条对照（PLAN §8 + 上游 docs/extension-api.md + src/inspectors/{types.d.ts,plugins.js}）

| 条款 | 结论 | 证据 |
|---|---|---|
| available/owns 绝不 spawn | ✅ | `lib/inspector-plugin.mjs:110-127` 只调 `detectTerminal`（fs.accessSync）；实测 100 次 available 后 fake spawn 计数 0（gate D3 + test） |
| open 默认逐字保真 `launch.executable`+`launch.argv` | ✅ | `lib/inspector-plugin.mjs:93`；我用真实上游 `handleInspectorAction` 端到端跑通：`ptyxis --tab --title sub:abcd1234 -- /usr/bin/inspector-runner --run … --index 0` |
| viewer 模式取 `steps[index].sessionFile` | ✅ | `:75-82`（index 优先级 params.index → target.index → 0，与上游 `resolveTarget` 校验一致）；上游确实写 `steps[].sessionFile`（`src/runs/background/async-execution.js:1125,1903,2013`） |
| argv 不经 shell | ✅ | `lib/terminal.mjs` 全 argv 数组；唯一字符串点是契约允许的 `xfce4-terminal -x`（`terminal.mjs:59`，且经 `formatCommand` 正确转义） |
| GUI 会话判定（WAYLAND_DISPLAY/DISPLAY 非空） | ✅ | `terminal.mjs:44-46,68`；顺序 ptyxis→gnome→kgx→kitty→foot→wezterm→alacritty→konsole→xfce4→x-terminal-emulator 与 §8.2 完全一致 |
| 15s 超时 + ctx.signal kill | ⚠️ 代码正确但零覆盖 | `:32-70`；我实测「abort 中途」会 reject + `child.kill()` 1 次；15s 定时路径无测试、无 gate、`OPEN_TIMEOUT_MS` 不可注入（见 F2） |
| 扩展无 pi-subagents 时静默 | ✅ | `extensions/inspector.js:34-37` `request.result` 未回填即返回 |
| ok:false 只 warn 不抛 | ✅ | `:38-43` 仅 `console.warn` |
| dispose 幂等 | ✅ | `:15-24` + 上游 `plugins.js` dispose 自带 `disposed` 守卫；D2 的二次 `session_start` 重注册通过 |
| 注册协议（version/名称正则/必需方法/status-close 可选/内置名冲突） | ✅ | 逐条对照 `src/inspectors/plugins.js:30-70`；`pi-sub-view` 命中 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| 返回值形状 `{content,details:{mode:"management",results:[]}}` + isError | ✅ | `:20-28` |

额外核实（不算问题，但值得记住）：`createEventBus` 把 handler 包成 `async` 再 `await handler(data)`（`pi-coding-agent/dist/core/event-bus.js`），但调用是同步发生的，所以 pi-subagents 的同步监听能在 `emit()` 返回前写好 `request.result` —— 我们的「回填读取」写法成立。扩展发现也成立：`~/.pi/agent/extensions/pi-sub-view` 软链目录靠 `package.json` 的 `pi.extensions` 被 `resolveExtensionEntries` 识别（`dist/core/extensions/loader.js:587-612`）；jiti 转译路径下 `import.meta.url` 正常（我用真实 jiti `tryNative:false` 实测加载成功、`VIEW_MJS` 正确）。reload 路径也安全：`agent-session.js:2971` 在 reload 前发 `session_shutdown`。

## 3. 发现（均为 P2：gate 抓不到，但真实场景才会暴露）

**F1（P2）`params.focus` 被忽略。** 上游文档明确要求外部 inspector 的 `open` "Preserve these arguments and respect `params.focus`"（`docs/extension-api.md` §Register an external inspector），Fleet 调用时确实传 `focus: true`（`src/tui/fleet.js:1454-1460`）。`lib/inspector-plugin.mjs:118` 的 `open` 从不读 `params.focus`。
影响小：ptyxis `--tab` 本来就切到新标签。最小修法：`plan()` 读 `params.focus`，非 ptyxis/kitty 时不额外做，ptyxis 保持现状并在返回文案里体现。

**F2（P2）15s 超时/kill 路径零覆盖且不可注入。** `OPEN_TIMEOUT_MS` 是模块常量（`:15`），`deps` 契约里的 `now` 完全未使用（`:83`）；`test/inspector-plugin.test.mjs` 无「spawn 永不触发」用例，gate D1–D5 也不碰它。也就是说「15s 超时真的会 kill」目前**只有代码没证据**。
最小修法：`launchDetached(..., {timeoutMs: deps.timeoutMs ?? OPEN_TIMEOUT_MS})`，加一个 `timeoutMs: 20` + fake spawn（不 emit spawn）断言 `kill()` 被调用且 `isError`。

**F3（P2）`defaultHasBinary` 用 `process.env.PATH`，且自动化永不执行它。** `lib/terminal.mjs:32` 读的是宿主 `process.env.PATH`，不是传入的 `env.PATH`；而 gate D5 在 headless 时于 `terminal.mjs:68` 的 GUI 判定处就返回 false（`gate.sh:609-612`），单测全部注入假 `hasBinary`。结论：真实 PATH 探测逻辑 0 覆盖，坏了全绿。我手工验证它现在是对的（真实 env 下返回 `{id:"ptyxis",bin:"ptyxis"}`，无标题时 argv 正确为 `["--tab","--",…]`）。
最小修法：`defaultHasBinary(bin, env)` 用 `env.PATH ?? process.env.PATH`；补一条单测把临时目录塞进 PATH。

**F4（P2，在「编译成单文件 pi」的安装下会升为 P1）viewer 模式假定 `process.execPath` 是 node。** `lib/inspector-plugin.mjs:99`。本机安全（`~/.pi/agent/bin/pi` → `node .../dist/bundle/cli.js`，实测 spawn 到 fnm 的 node）。但 pi 存在 compiled/bun 构建（`pi-coding-agent/package.json` 的 `build:binary` 产出 `dist/pi`，`loader.js:469` 注释也确认 compiled binaries 是受支持运行时）；那种安装下 viewer 会 spawn `pi view.mjs --file …`，而 pi 会把第一个位置参数当 **prompt**（真正会烧钱/走错路，不是报错）。
最小修法：`const exec = /^node(js)?(\.exe)?$/.test(path.basename(process.execPath)) ? process.execPath : launch.executable`（`launch.executable` 就是上游 `resolveNodeExecutable()`）。

**F5（P2）`signal` 的 aborted 检查与监听注册之间有一个可丢失的取消窗口。** `:34` 先查 `signal.aborted`，`:58` 才 `addEventListener`；AbortSignal 对「已 abort 后新增的监听」不会触发，因此该窗口内取消会被忽略并照常开窗。
最小修法：`:58` 之后再 `if (signal?.aborted) { finish(new Error("inspector open was aborted")); return; }`。

（另：`cwd` 取 `target.status.cwd`（`:85`）传给 spawn，若该目录已被删（worktree 清理后）会 ENOENT → `isError`，行为可接受，仅记录。）

## 4. 结论

**PASS（无 P0/P1）。** gate 独立复跑 EXIT=0、D1–D5 全 PASS、18 个单测全绿；契约硬项（探测零 spawn / launch 逐字保真 / viewer 用 sessionFile / argv 不经 shell / GUI 判定 / 静默注册 / 幂等 dispose）逐条对得上，并且我用真实上游 dispatcher 端到端验证过 open 的真实命令。5 条 P2 都是「gate 抓不到、真实场景才会露」的覆盖/环境假设问题，建议随下一个小改动一起收（F4 在 compiled-pi 安装下必须修）。
