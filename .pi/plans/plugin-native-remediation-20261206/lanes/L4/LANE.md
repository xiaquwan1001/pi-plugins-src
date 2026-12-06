# L4 — fork-absorb（pi-session-fork 退役，fork+重放并入 pi-session-lock）
## 改了什么
- `pi-session-lock/lib/fork.mjs`：`forkSessionWithReplay` 从 `pi-session-fork/lib/fork.js` 原样搬入（JSDoc 契约/返回值不变：`{ok,cancelled?,reason?,error?,replayed?}`；单条重放失败不影响 fork；取消/异常不向外抛）。
- `extensions/session-lock.ts` 改 `import … "../lib/fork.mjs"`（extensions/ 下 ESM 必须 `../`，`/session-lock-fork(--auto)` 行为不变）；`package.json` 0.7.1 去 `pi-session-fork` 依赖、`files` 加 `lib`；删本地 `node_modules/pi-session-fork` 软链（`pi-session-follow` 保留）。
- `test/fork.test.mjs` 重写为注入假 `ctx.fork` 的单测 7 项（正常/带 carry 重放/单条失败仍 ok/cancelled/异常/无 leaf/参数覆盖），不起真实会话；原端到端自动 fork 用例移到 `test/auto-fork.test.mjs`（`npm test` 仍跑）。
- `pi-session-fork`：删 `extensions/fork.js`（不再注册 `/fork-session`）、`lib/fork.js` 留档，`package.json` 0.2.0+private+去 `pi.extensions`，README 退役横幅（改用原生 `/clone`），CHANGELOG 记退役。
## gate 尾巴（gate.sh --lane L4，rc=0；其 import 断言原写 `./lib`，已由 L0 改为 `../lib/fork.mjs`）
```
  PASS  lock 扩展改用本地 lib/fork.mjs（../lib/fork.mjs）
  PASS  lock 不再依赖 pi-session-fork 包
  PASS  lock fork 单测通过
  PASS  pi-session-fork 不再注册 /fork-session
  PASS  fork README 有退役横幅 / tag legacy-fork-0.1.0 存在
== 汇总：PASS 7 / FAIL 0 / SKIP 0 ==
```
## commit / tag
lock `15fc6c7f94689a72d99f4e6c24c7bbae791c4ffe`（0.7.1）｜fork `b0999a1885553701ce859c9ba20f264f164dc43e`（0.2.0）｜tag `legacy-fork-0.1.0`（annotated）→ `71b46aa`（0.1.0 基线）。
## 未决项
1. L5：从 `settings.json` 删 `../../pi-plugins/pi-session-fork` 后「不加载」才真实生效。
2. `test/auto-fork.test.mjs`（端到端自动 fork）未复跑：需真实 `pi`，settings 退役条目由 L5 清；人工验 `PI_SESSION_LOCK_CONFLICT=fork` 下 B 落入新文件且 header 带 parentSession。
