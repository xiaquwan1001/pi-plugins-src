# w3 — P1-6：pi-mailbox 异步投递失败不再静默丢件

- 事实：宿主 `pi.sendUserMessage()` 返回 `void`，reject 被 `agent-session.js:2909-2917` 吞成 `emitError`
  ⇒ `drainInbox()` 的 `try/catch` 只接得住同步抛，异步失败（压缩期拒绝提交）照样删件 + `delivered++`。
- 改动：`DrainDeps.send` → `void | Promise<void>`；`index.ts` 的 `send:` 把返回值交出去；
  `delivery.ts` 新增 `isThenable()`：同步/`undefined` 走原路径（行为一字不变，抽出 `commitDelivered()` 复用）；
  thenable ⇒ 先不删件，`void result.then(删件+delivered++/onDelivered/delivered.log, requeueClaimed+error.log
  where:"sendUserMessage-async")`（挂满两个分支 ⇒ 无 unhandled rejection，也不 await ⇒ `drainInbox()` 返回仍是同步语义，
  thenable 那一批不计入）。`pendingAsync` 让末尾「本轮没投出去就放回」跳过结果未定的件（否则边等边放回 = 重复投递）。
- 不重复投递：认领阶段已 rename 成 `.delivering`，扫描只看 `*.json`；reject 放回原名。
- 测试 `test/async-delivery.test.mjs`（4 条，用 `../index.ts?t=` 新实例 + 假宿主）：
  reject ⇒ 件仍在 `inbox/` 原名、`error.log` 有 `sendUserMessage-async`+`host refused`、`/mailbox` 显示已投递 0；
  resolve ⇒ 件删且已投递 1 + `delivered.log`；同步 `undefined`、同步抛两条零回归。
- 阴性控制：把 `.then` 的 rejection 处理器摘掉 ⇒ `send 返回 reject…` 用例红（件被删/无 error 行/出现
  unhandled rejection），已还原 ⇒ 4/4 绿。
- 门：`npm test -w pi-mailbox` 61 pass / 1 skip（原 57+1，+4）；`gate.sh --lane w3` pass=4 fail=0 skip=0；
  `node pi-mailbox/bin/contract-check.mjs` pass=20 fail=0；`npx tsc -p tsconfig.json --noEmit` rc=0。
- 残留：若宿主返回的 promise **永不 settle**，该件会一直以 `.json.delivering` 留盘（不被 `*.json` 扫描到，
  等下次换会话 `dropStaleHandoffs` 或收件箱 GC 处理）。宿主目前返回 void，此路径只在未来改动时才可能触发。
