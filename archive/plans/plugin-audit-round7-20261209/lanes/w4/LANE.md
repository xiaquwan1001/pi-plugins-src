# w4 — context-meter 阈值贯通 / reload-queue 诚实化+复用 kit / wechat 启动退避
结论：A2-F2/F22/F1/F3/F15/F18、A3-P2-3 全部落地；`gate.sh --lane w4`（不加 --fast）= **pass=11 fail=0 skip=0**；`npx tsc -p tsconfig.json --noEmit` rc=0。
## 改动
- context-meter：`report(s, thresholds = THRESHOLDS)` / `verdict(s, thresholds = THRESHOLDS)`，档位由 `crossed(s.percent, thresholds)` 选（默认 3 档文案逐字不变），工具与 `/context` 两处传 `thresholds`；用例 +2（env=1% ⇒ 正文「已过 1%」；verdict 自定义两/三档），13 → 15。
- peer 下限：`context-meter` / `pi-reload-queue` 的 `peerDependencies["@earendil-works/pi-coding-agent"]` `>=1.0.0 → >=1.8.0`，两包 CHANGELOG 各一行（A2-F22）。
- reload-queue：派发 catch 只接同步抛错 ⇒ 删「派发失败 notify」空头承诺，改 `appendAudit({kind:"dispatch-failed",command,error})`（README「已知限制」补一条）；删 `as never` 与「宿主没导出 Keybinding」注释（`registerShortcut(SHORTCUT)` 直接过 `KeyId`，`src/queue.ts` 同源注释同改）；加 `dependencies{"pi-plugin-kit":"0.2.0"}`，手写 agent 目录解析换 `agentDir()`、追加前走 `rotateLog()`（文件名/kind 不变）；README 17→18 条、装配 12→13。
- wechat：启动阶段（还没成功轮询过）的 fetch failed 按 1s/2s/4s 退避并记 `poll-retry{attempt,backoffMs}`，3 次后交回通用退避；`pollFailStreak` 进 heartbeat（成功归零；成功后再失败另写 `state:"poll-failing"` 心跳且 `pollOkAt` 留上次成功 ⇒ `heartbeatFresh` 不会被骗绿；从未成功时不写心跳）。用例 +2。
## 阴性控制（做坏 ⇒ 红 ⇒ 还原 ⇒ 绿）
- 工具/命令 `report(s, thresholds)` 回退成 `report(s)` ⇒「env 阈值压到 1% 时 report() 的正文也说已过」红（14/1）；还原 ⇒ 15/0。
- 删 `appendAudit({kind:"dispatch-failed"…})` ⇒「settled 后恰好 fire 一次」红（17/1）；还原 ⇒ 18/0。
- `STARTUP_POLL_RETRIES` 3 → 0 ⇒「启动首轮 poll 吃 fetch failed…」红（14/1）；还原 ⇒ 15/0。
- 静态对照（HEAD 读取）：`grep -c 'as never'`=3、README `17 条`=1、`function report(s: Snapshot)`=1、reload-queue `pi-plugin-kit`=0 ⇒ 改前对应 4 条 A 断言必红。
## 残留
- 根 `package-lock.json` 未刷新（禁 npm install + 边界外）：`pi-reload-queue` 缺 `dependencies`、`context-meter` peer 仍旧值 ⇒ wave C 的 `npm install`（或 w6）需一并更新，否则 `npm ci` 报 lock 不匹配。
- context-meter 漂移基线 `.pi/plans/monorepo-20261206/pkgjson-expected/context-meter.json` 仍写 `>=1.0.0`（属 w6 边界）⇒ monorepo gate `A:blob:context-meter` 会红（唯一差 1 行）。
- 顺手修 `pi-wechat-gateway/test/npm-install.test.mjs` 的既有脆弱点：`npm install --offline` 命中缓存时工作区依赖已装好，无条件 symlink 会 EEXIST（本机现可复现）；改为「已装到就跳过 + 末尾断言两个工作区包都可解析」。
