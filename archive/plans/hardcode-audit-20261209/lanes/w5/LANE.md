# w5 — `/handoff-new` 换手后读旧 ctx（stale ctx）修复

真 bug（w4 渲染真流程截图时发现）：每次交接成功后 TUI 都会多一条
`Extension "command:handoff-new" error: This extension ctx is stale after session replacement`。
和第 7 轮 pi-auto 2.1.3 同类：宿主 `ExtensionRunner.assertActive` 把「会话换掉之后访问旧 ctx」当致命错误。

## 1. 定位（修前，`HEAD:pi-agent-handoff/extensions/pi-agent-handoff.ts` 行号）

`log()` 闭包是唯一的现场：它每次调用都**现读** `ctx.cwd`（`233`），`sessionId` 在 `231` 也是现读的。

换手（`321` `ctx.newSession(...)`）之后才发生的读取：

| 位置（修前） | 路径 | 换手后是否执行 |
| --- | --- | --- |
| `354` `log({ event: "swapped" })` → `233` `ctx.cwd` | 成功换手（**主路径，每次交接必炸**） | 是 |
| `344`→`refuseTimeout` → `refuse` → `233` | `newSession` 超时（换手可能已落地、也可能没落地） | 是（不确定，必须也不能抛） |
| `348` `refuse("switch-cancelled", …)` → `233` | `session_before_switch` 挡下（ctx 未失效，但同一出口形式） | 是（ctx 仍活） |
| `336` `log({ reason: "error" })` + `337` `ctx.ui.notify` | `newSession` 抛错（未换手） | 是（ctx 仍活） |

换手前就发生的读取（`182/186/191/193/195/199/202/261/267/271/282/288/315/313`）无害，但 `315` 的
`ctx.sessionManager.getSessionId()` 也一并改用入口快照，保持「一个值一个来源」。
`withSession(replacementCtx)` 内部（`324-333`）用的是 replacement ctx，本来就正确，未动。

**结论**：`swapped` 那条审计是必炸点；`timeout` 那条是潜在炸点（chicken-and-egg：换手成功但 wait 超时）。

## 2. 修法（最小，不动协议、不改审计字段语义）

`extensions/pi-agent-handoff.ts` handler 入口把要用的值快照成普通值，出口只碰快照：

```ts
const cwd = ctx.cwd;                                  // 换手后宿主把这条 ctx 判死
const sessionId = ctx.sessionManager.getSessionId();
const mode = ctx.mode;
const ui = ctx.ui;                                    // 换手后连 ctx.ui 这个属性都读不得 ⇒ 取引用
const log = (event) => appendHandoffAudit(STATE_DIR, { via, cwd, sessionId, replay, ...event });
const refuse = (...) => { log(...); ui.notify(...) };
```

- `refuse`/`log` 的签名、事件集（`dispatch`/`refuse`/`swapped`）、字段（`via`/`cwd`/`sessionId`/`replay`/
  `briefBytes`/`replacementSessionId`/`error`）全部不变 ⇒ 不需要 `stale-ctx-skip` 之类新事件
  （`src/audit-log.ts` **未改动**：没有新事件、没有类型改动）。
- 换手后的 `notify` 用入口取到的 `ui` 引用，不是 `ctx.ui` ⇒ 不需要 try/catch，也就没有「静默吞错」。
- handler 内所有 `ctx.cwd`/`ctx.mode`/`ctx.sessionManager.getSessionId()` 换成快照（`ctx.sessionManager.
  getSessionFile()` 仍在换手前读，保留原样）。

## 3. 测试（node:test，沿用现有夹具）

`test/harness.mjs`：新增 `createHost({ staleCtx: true })` + `host.makeStale()`（照 pi-auto
`test/helpers.mjs` 的 `staleCtx`/`makeStale` 形状）：ctx 包 Proxy，`cwd`/`mode`/`sessionManager`/`ui`
在 `stale=true` 后一读就抛 `This extension ctx is stale after session replacement or reload.`；标志在
假 `newSession` **真换手之后**（`await opts.withSession(...)` 之后、`return { cancelled: false }` 之前）翻。

`test/audit-log.test.mjs` 新用例：
`换手成功后 ctx 已失效 ⇒ 命令不抛，swapped 仍带换手前的 cwd/sessionId`
- 前置断言 `assert.throws(() => host.ctx.cwd, /stale after session replacement/)` ⇒ 夹具真的把 ctx 判死了
  （否则这条会是假绿）；
- `await host.command(BRIEF)` 不 rejects；
- `audit.log` 仍是 `dispatch` + `swapped`，且 `swapped.cwd === "/tmp/work-before"`、
  `swapped.sessionId === "aaaaaaaa-1111-…"`（都是**换手前**的值，不是换手后补的）。

## 4. 阴性控制（实测两次）

把 `log` 改回读活 ctx（`{ via, cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(), replay, ...event }`）：

```
$ node --test pi-agent-handoff/test/audit-log.test.mjs
✖ 换手成功后 ctx 已失效 ⇒ 命令不抛，swapped 仍带换手前的 cwd/sessionId
  Error: This extension ctx is stale after session replacement or reload.
      at log (extensions/pi-agent-handoff.ts:240:51)
      at Object.handler (extensions/pi-agent-handoff.ts:361:5)   ← swapped 那条
ℹ tests 9  pass 8  fail 1
```

还原修法后同一文件 9/9 绿。

## 5. 对账

```
$ timeout -k 10 420 npm test -w pi-agent-handoff
ℹ tests 91   pass 91   fail 0   skipped 0        （修前 90）
$ npm run typecheck                              rc=0
$ bash scripts/check-release-face.sh --tests
PASS S:test:pi-agent-handoff                用例 91   SUMMARY pass=12 fail=0 skip=0
```

`registry.tsv` 该行「用例 90 → 91」（只改数字）。未 bump 版本、未 commit。

## 6. 改动文件

- `pi-agent-handoff/extensions/pi-agent-handoff.ts`（入口快照 + 出口用快照/`ui` 引用）
- `pi-agent-handoff/test/harness.mjs`（`staleCtx` / `makeStale`）
- `pi-agent-handoff/test/audit-log.test.mjs`（新用例）
- `registry.tsv`（用例数）

`pi-agent-handoff/src/audit-log.ts` 未改；其它包未动。

## 7. 残留风险

- 真宿主的 `assertActive` 到底覆盖哪些属性，夹具是按 pi-auto 第 7 轮的经验形状模拟的（`cwd`/`mode`/
  `sessionManager`/`ui`）；如果宿主还额外在 `waitForIdle()` 返回后就把 ctx 判死，`session_start` 之外的
  其它 hook 仍需各自复查（本次只修 `/handoff-new` 命令面，`session_start` 读的是新 ctx，天然安全）。
- `parentSession` 仍在换手前读 `ctx.sessionManager.getSessionFile()`；若宿主在 `newSession` 调用**内部**
  就先判死旧 ctx（而不是返回后），这里会是下一个炸点 —— 夹具按「返回后判死」建模，未覆盖该形状。
