# A2 lane — 5 个未深度审计包的只读取证（2026-12-09）

范围：`mcp-stdio-server/`、`pi-plugin-kit/`、`pi-reload-queue/`、`web-search/`、`context-meter/`。
纪律：只读（未改产品代码、未 `npm install`、未 commit、未 `/reload`）；全部外部命令套 `timeout -k`。

## 结论（一页）

1. **没有 P0。** 5 个包的 113 条用例全绿（mcp 14 / kit 23 / reload-queue 18 / web-search 45 / context-meter 13），
   宿主符号零漂移（逐个 grep 过 `dist/core/extensions/types.d.ts`），无一处硬编码宿主上限（无 2000 行 / 50KB 类常量）。
   版本四方一致：kit 0.2.0、mcp-stdio-server 0.1.0（已发 npm）、web-search 0.3.2、context-meter 0.1.4 与 npm 同号；
   `pi-reload-queue` 从未发 npm（404），但 tarball 自洽、`import` smoke 过。
2. **唯一的 P1 在 `pi-reload-queue`**：`agent_settled` 里 `try { pi.sendUserMessage(...) } catch` 接不住异步失败
   （宿主签名就是 `void`，`types.d.ts:1320`）——正是本包要消灭的「静默丢一次 reload」，而这条 catch 的产品价值≈0。
3. **两处「名不副实」是最贵的**（都是 5 行级修法）：context-meter 的 `PI_CONTEXT_METER_THRESHOLDS` 只影响底栏，
   `report()/verdict()` 仍写死 40/60/80（README 的排障步骤会自相矛盾，已实测复现）；reload-queue 的 `as never`
   与它 5 行注释断言「宿主导不出 Keybinding」——实际 `registerShortcut(KeyId)`，`"ctrl+shift+r"` 直接可赋值（tsc rc=0）。
4. **发布面**：`pi-web-search-local` 的 tarball 漏 `CHANGELOG.md`（其余 4 包都带）；`web-search` CLI 的 `key`/`default`
   不校验 provider —— `key nosuchprovider x` 抛栈退 1（README 承诺 2），`default bogus` 静默写坏默认值退 0（已实测）。
5. **跨包重复**：kit 是「单点化」的那一份，但 `kit.once` 产品零调用（pi-auto 有自己的 `kit/schedule.ts:20` 同实现）、
   `kit.DEFAULT_LOG_MAX_BYTES` 零调用（2 MiB 在 3 处各写一遍）、`agentDir` 的解析在 reload-queue 与 web-search 各又写一份
   （web-search 那份还不看 `PI_CODING_AGENT_DIR`）。这是本 lane 最值得派的活（都不动语义，只换调用点）。

---

## 核销表（README/注释声称 → 代码实际路径）

| # | 声称（出处） | 代码实际 | 判定 |
|---|---|---|---|
| 1 | mcp-stdio-server 被 wechat `src/mcp.ts` 与 web-search `mcp-server.mjs` 消费（README:32-36） | `pi-wechat-gateway/src/mcp.ts:196,206`、`web-search/mcp-server.mjs:26` | ✅ 成立 |
| 2 | 零宿主 import / 协议版本由调用方传（README:26-28） | `mcp-stdio-server/index.mjs` 只 import `node:string_decoder`；`protocolVersions` 参数化（:120-130） | ✅ 成立 |
| 3 | 「两个包的 `test/npm-install.test.mjs`（wechat）」（README:40） | 只有 `pi-wechat-gateway/test/npm-install.test.mjs`；web-search 无此文件 | ❌ 名不副实（F14） |
| 4 | 5 个错误码与协议同名同值（README:12-14） | `index.mjs:24-30`，用例断言字面值（`stdio-server.test.mjs:56`） | ✅ 成立 |
| 5 | kit 「零状态 / 失败不抛」（README:5-7） | `index.mjs` 无模块级缓存，全部 `try/catch` 返回 `undefined`/`false` | ✅ 成立 |
| 6 | kit 「`pidAlive` 在无 /proc 的平台恒 `false`」（README:8） | `index.mjs:170` `ENOENT && !hasProcFs()` ⇒ `killProbe()`（活则 true） | ❌ 反向漂移（F4） |
| 7 | kit README 导出清单（README:3-4） | README 少列 `mergeBatch`、`DEFAULT_LOG_MAX_BYTES` | ❌ 漏列（F16） |
| 8 | reload-queue「`agent_settled` 派发失败 ⇒ `notify(warning)`」（ext:163-167） | `sendUserMessage` 返回 `void`，catch 只接同步 throw | ⚠️ 半成立（F1） |
| 9 | reload-queue「宿主没导出 `Keybinding` ⇒ 只能 `as never`」（ext:167-172） | `registerShortcut(shortcut: KeyId)`（`types.d.ts:1283`），`KeyId` 含 `${M}+${Key}` 递归模板 | ❌ 前提不成立（F3） |
| 10 | reload-queue「17 条」用例（README:120） | 实际 18（5 状态机 + 13 装配） | ❌ 数字漂移（F15） |
| 11 | reload-queue `aborted` 照旧兑现（README「aborted 的口径」） | ext:155-160 + 用例「aborted 的 settle 照旧兑现」 | ✅ 成立 |
| 12 | reload-queue 独立可装（README「安装」） | `npm pack` 8 文件含 `extensions/`+`src/`+`docs/`；`node --input-type=module -e import(...)` rc=0；host 用 jiti 加载 .ts（`dist/core/extensions/loader.js:2`） | ✅ 成立（本机源树态；真安装态未跑，见 F22） |
| 13 | web-search「退出码 2 = 未知 provider」（README:205） | `bin/websearch.mjs:213-224` 的 `key` 分支不校验 → 抛栈退 **1**；`default` 分支不校验 → 退 0 并写坏默认值 | ❌ 契约破（F5） |
| 14 | web-search「keyring 查询走 `pi.exec`、5s 上限、miss 缓存 30s」（README:80-86） | `index.ts:48-57`、`config.ts:225-266` | ✅ 成立 |
| 15 | web-search「项目级 `baseUrl` 不可信」（README:64-78） | `config.ts:478-495`（`dropEndpoint` + `endpointHost()` 只回显 host） | ✅ 成立 |
| 16 | web-search「`/websearch zone` 保存 SERP zone」（README:57） | `index.ts:163-171` 走 `saveCredential(..., "zone")`；**CLI 无 zone 入口**（`grep -n zone bin/websearch.mjs` 只有注释/help 文本） | ⚠️ 扩展成立、CLI 缺口（F19） |
| 17 | web-search 「`web_providers` action = list/test」（tools.ts:60） | `runWebProviders` 只判 `=== "list"`，其余一律落到 test 分支（`tools.ts:284,301`） | ⚠️ 非法值不报错（F11） |
| 18 | web-search「publish order：先 mcp-stdio-server」（README:200-203） | 两者都已在 npm（0.1.0 / 0.3.2） | ✅ 成立 |
| 19 | context-meter「插件不持有任何窗口常量」（README「已知限制」） | 窗口全部来自 `getContextUsage().contextWindow` / `ctx.model.contextWindow`（ext:59-62） | ✅ 成立 |
| 20 | context-meter「`PI_CONTEXT_METER_THRESHOLDS` 覆盖阈值（同时作用于 `/context` 的标记与底栏）」 | 只影响底栏（ext:129）；`report()` 写死 `THRESHOLDS`（:101）、`verdict()` 写死 40/60/80（:82-90） | ❌ 半可配置（F2） |
| 21 | context-meter「13 例」（README:74） | 13 | ✅ 成立 |
| 22 | context-meter「底栏重画时机 = session_start / agent_end / 工具与命令」（README:68） | ext:163,166,150,170 | ✅ 成立 |

---

## Findings（按性价比排序）

### F1 — P1 — reload-queue 的「派发失败」提示接不住异步失败
- 锚点：`pi-reload-queue/extensions/pi-reload-queue.ts:158-166`（`try { pi.sendUserMessage(...) } catch`）；宿主签名 `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1320-1324`（返回 `void`）。
- 复跑：`grep -n "sendUserMessage" -A6 node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts | sed -n 1,12p`（看到 `): void;`）；`grep -n "sendUserMessage" pi-reload-queue/extensions/pi-reload-queue.ts`。
- 修法：`takeOnSettle` 已把 pending 清掉，派发这一步不该再假装能报错。
  1) 把 catch 的注释改成「同步 throw 兜底；异步失败宿主自己记日志」；
  2) 真正需要的是**结果确认**：`agent_settled` 后一轮内没看到 `session_start(reason=reload)` 就说明丢了（可选，下一轮再做）。
  3) 最小动作：删掉 `notify(... 派发失败 ...)` 或降为 `appendAudit({kind:"dispatch-failed"})`，别让读者以为这里有保障。
- 值得做/风险：值高（本包的存在意义就是「不静默丢 intent」），风险零（只动文案与审计）。

### F2 — P2 — context-meter 的阈值覆盖没进 `report()/verdict()`，README 的排障步骤会自相矛盾
- 锚点：`context-meter/extensions/pi-context-readout.ts:82-90`（`verdict` 写死 40/60/80）、`:101`（`THRESHOLDS.map`）、`:129`（只有这里用 `thresholds`）；`context-meter/README.md`「排障」段。
- 复跑：`cd context-meter && PI_CONTEXT_METER_THRESHOLDS=1 node --input-type=module -e "const m=await import('./extensions/pi-context-readout.ts');console.log(m.report({at:'t',tokens:20,contextWindow:10000,percent:0.2,remainingTokens:9980,remainingPercent:99.8,model:'x/y',known:true}))"`
  → 输出仍是「阈值：40% 未到 / 60% 未到 / 80% 未到」「未到 40%」。
- 修法：`report(s, thresholds = THRESHOLDS)`、`verdict(s, thresholds = THRESHOLDS)`（用 `crossed(s.percent, thresholds)` 选文案）；
  工具/命令两处 `report(s)` 改成 `report(s, thresholds)`，`crossed` 的默认值保持 `THRESHOLDS`（对外兼容）。
- 值得做/风险：值高（自证通路），风险低（纯函数签名加可选参）。

### F3 — P2 — reload-queue 的 `as never` 与 5 行注释建立在不存在的前提上
- 锚点：`pi-reload-queue/extensions/pi-reload-queue.ts:167-172`；宿主 `types.d.ts:1283-1286`（`registerShortcut(shortcut: KeyId, ...)`）、`pi-tui/dist/keys.d.ts:41`（`KeyId = BaseKey | ModifiedKeyId<BaseKey>`）。
- 复跑：在仓外建 `node_modules` 软链后跑 `tsc --noEmit --strict` 通过（本轮实测 rc=0）：
  `mkdir -p /tmp/kc && ln -sfn $PWD/node_modules /tmp/kc/node_modules && printf 'import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";\nexport function r(pi: ExtensionAPI){const S="ctrl+shift+r"; pi.registerShortcut(S,{handler:()=>{}});}\n' > /tmp/kc/c.ts && cd /tmp/kc && /home/xuqianhui/pi-plugins/node_modules/.bin/tsc --noEmit --strict --module esnext --moduleResolution bundler --target es2022 c.ts`
- 修法：`pi.registerShortcut(SHORTCUT, {...})`，删掉 `as never` 与整个「Keybinding 不是 export」注释块（改一句：`SHORTCUT` 的字面量类型即 `KeyId`）。
  另外 `src/queue.ts:28-31` 的同一段注释也要跟着改（两处同源说法）。
- 值得做/风险：值中高（`as never` 会掩盖将来真正的键名拼错），风险零（`npm run typecheck` rc=0 已验证）。

### F4 — P2 — kit README 说 `pidAlive` 在无 /proc 平台「恒 false」，代码其实会 `kill(pid,0)` 探测
- 锚点：`pi-plugin-kit/index.mjs:160-174`（`ENOENT && !hasProcFs()` ⇒ `killProbe`）、`:139-148`（EPERM/EACCES 也算活）；`pi-plugin-kit/README.md:8`。
- 复跑：`grep -n "killProbe\|hasProcFs" pi-plugin-kit/index.mjs`；`grep -n "恒 \`false\`" pi-plugin-kit/README.md`。
- 修法：README 那句改成「无 `/proc` 时退回 `kill(pid,0)`：活着 `true`、证明不了 starttime（给了 `start` 也按活处理）；
  读不到且无 `/proc` 才 `false`」。这是判活口径的**安全方向**，文档必须与代码同向（判死会导致抢活主人）。
- 值得做/风险：值中（doc-only，但读者会按 README 的「恒 false」写出错误的降级逻辑），风险零。

### F5 — P2 — web-search CLI：`key` / `default` 不校验 provider，破了 README 的退出码契约
- 锚点：`web-search/bin/websearch.mjs:207-224`（`key` 直接 `saveCredential`）、`:225-232`（`default` 直接 `setDefaultProvider`）；`web-search/config.ts:558-560`（`throw`）；README:200-208（退出码表）。
- 复跑：
  `cd /tmp && mkdir -p wsh && HOME=/tmp/wsh WEBSEARCH_KEYRING=0 node /home/xuqianhui/pi-plugins/web-search/bin/websearch.mjs key nosuchprovider abc; echo rc=$?` → 栈 + **rc=1**
  `HOME=/tmp/wsh2 node .../websearch.mjs default bogus; echo rc=$?` → `rc=0` 且把 `WEBSEARCH_DEFAULT_PROVIDER=bogus` 写进 env 文件（之后 `search`/`fetch` 全部退 2）。
- 修法：两个分支各加 3 行守卫（与扩展 `/websearch key|default` 同口径）：`if (!getProvider(providerId)) { console.error(...); process.exit(EXIT_USAGE); }`（`default` 额外放行 `"auto"`）。
  顺手把 `saveCredential` 的 `throw` 在调用点包成 `EXIT_USAGE`，别让用户看栈。
- 值得做/风险：值高（对外契约 + 自伤配置），风险零（`test/cli-exit-codes.test.mjs` 补两条断言即可）。

### F6 — P2 — mcp-stdio-server 不实现 `notifications/cancelled`，MCP 侧取消等于没取消
- 锚点：`mcp-stdio-server/index.mjs:143-145`（通知一律 `return null`）；`web-search/mcp-server.mjs:62-78`（`callTool` 拿不到 signal，只有 `progressToken/emit`）。
- 复跑：`grep -n "cancelled\|signal" mcp-stdio-server/index.mjs web-search/mcp-server.mjs`（skeleton 里除 `AbortSignal` 相关字样外零命中）。
- 修法：skeleton 里加 `const inflight = new Map<id, AbortController>()`：`tools/call` 前 `set`，`finally` `delete`；
  `notifications/cancelled` 的 `params.requestId` 命中的就 `abort()`；`callTool` 的 io 增加 `signal`。
  web-search `callTool` 把 `signal` 透进 `entry.run({..., signal})`（`tools.ts` 的 `ToolSession.signal` 已经是现成字段）。
- 值得做/风险：值中高（一次取消能省掉 60s×N 的 curl / 一次 Firefox 渲染），风险中（要在 skeleton 里加状态，得补 3 条用例）。

### F7 — P2 — web-search 的 `setEnvValue` 是非原子读改写（共享 `.env` 会被截断）
- 锚点：`web-search/config.ts:521-546`（`readFileSync` → 拼行 → `writeFileSync`）。
- 复跑：`grep -n "export function setEnvValue" -A16 web-search/config.ts`（无 tmp+rename）。
- 修法：先写 `${path}.${process.pid}.tmp` 再 `renameSync`（与 `pi-plugin-kit` 的 `writeJsonAtomic` 同形状，但这里是文本：就地写 4 行 tmp/rename，不必给 kit 新增 API）；
  失败路径 `rmSync(tmp,{force:true})`。两条并发 `websearch key`（或扩展 + CLI 同时）今天就可能让文件半截。
- 值得做/风险：值中（凭据文件损坏是「下次全都 401」级别），风险低。

### F8 — P2 — web-search 硬编码 `~/.pi/agent`，不看 `PI_CODING_AGENT_DIR`
- 锚点：`web-search/config.ts:89-90`（`GLOBAL_ENV_PATH` / `GLOBAL_CONFIG_PATH`）、`:336`（`~/.pi/agent/.env`）；对照 `pi-plugin-kit/index.mjs:34-42`（`agentDir`）与 `pi-reload-queue/extensions/pi-reload-queue.ts:44`（那份**看了** env）。
- 复跑：`grep -rn "PI_CODING_AGENT_DIR" web-search/ | head`（零命中）；宿主 `dist/config.js:514`（`--agent-dir` 就是设这个变量）。
- 修法：`const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent")`，
  `GLOBAL_ENV_PATH/GLOBAL_CONFIG_PATH/.env` 三处一起换；或者直接 `import { agentDir } from "pi-plugin-kit"`（web-search 已有一个 workspace 依赖，代价小）。
- 值得做/风险：值中（`--agent-dir` 用户今天必须把 key 放在默认目录），风险低（GLOBAL_* 是导出常量，改求值点即可）。

### F9 — P2 — `kit.once` 产品零调用：pi-auto 自带一份同实现
- 锚点：`pi-plugin-kit/index.mjs:197-201`；重复实现 `pi-auto/src/kit/schedule.ts:19-24`（`once` 也 `unref`），6 处 import 全指向后者（`grep -rn 'from "\.\./kit/schedule.ts"' pi-auto/src`）。
- 复跑：`grep -rn "once(" --include=*.ts pi-auto/src | grep -v "schedule.ts"; grep -rn "pi-plugin-kit" pi-auto/src/kit/*.ts`（`kit/paths.ts` 只 import 了 agentDir/localDate/pidAlive/procStart/readJson/rotateLog/shellQuote/writeJsonAtomic，**没有 once**）。
- 修法：二选一，别留两份 —— ① `pi-auto/src/kit/schedule.ts` 的 `once` 改成 `export { once } from "pi-plugin-kit"`（`every/cancel/unref` 仍留本地，kit 没有）；
  ② 或从 kit 删掉 `once`（kit 已发布 0.2.0 ⇒ 删导出是 major，不划算）。⇒ 选 ①。
- 值得做/风险：值中（kit 的存在理由就是「这句话只有一份」），风险低（同语义：`Math.max(0, ms)` + `unref`）。

### F10 — P2 — `rotateLog` 三份口径 + 2 MiB 常量三处硬编码（kit 那份是最弱的）
- 锚点：`pi-plugin-kit/index.mjs:75`（`DEFAULT_LOG_MAX_BYTES`，**零调用**：`grep -rn DEFAULT_LOG_MAX_BYTES` 只在 kit 内）、`:85-93`（单代 `.1`）；
  `pi-mailbox/src/log.mjs:16,38-63`（`<file>.<pid>` + prune，注释写明「`.1` 会让同一批证据丢掉一半」）；
  `pi-auto/src/kit/paths.ts:86`（又写一遍 `2 * 1024 * 1024`）。
- 复跑：`grep -rn "1024 \* 1024" pi-plugin-kit/index.mjs pi-auto/src/kit/paths.ts pi-mailbox/src/log.mjs`。
- 修法：① `pi-auto/src/kit/paths.ts:86` 改 `import { DEFAULT_LOG_MAX_BYTES } from "pi-plugin-kit"; const AUDIT_MAX_BYTES = DEFAULT_LOG_MAX_BYTES;`（或直接用）；
  ② kit README/CHANGELOG 给 `rotateLog` 加一句「单代 `.1`，多进程同写会互相覆盖；需要保证据用 `<file>.<pid>` 变体（见 pi-mailbox）」——
  它是发布面 API，别让外部消费者踩 mailbox 已经踩过的坑。③ mailbox 那份保持不动（它有 prune 语义）。
- 值得做/风险：值中（跨包口径一致 + 发布面提示），风险低（只改常量来源，不动轮转实现）。

### F11 — P2 — `web_providers` 的非法 `action` 静默跑成连通性测试
- 锚点：`web-search/tools.ts:284`（只判 `=== "list"`）、`:301`（其余全部进 test 循环）；`web-search/mcp-server.mjs:46-49`（schema 只是 advertise，服务端不校验）。
- 复跑：`node -e` 走 MCP：`printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"web_providers","arguments":{"action":"bogus"}}}\n' | node web-search/mcp-server.mjs`（会真去打一次 `hello world`）。
- 修法：`tools.ts` 开头加 `if (params.action !== "list" && params.action !== "test") throw new Error('web_providers action must be "list" or "test"')`。
- 值得做/风险：值中（会烧额度/时间），风险零。

### F12 — P2 — web-search 一次 `web_search` 没有总时限，最坏 ~7×65s
- 锚点：`web-search/tools.ts:167`（`while (idx < candidates.length)`，无 deadline）、`web-search/client.ts:124-133`（每轮 `--max-time timeoutMs/1000` + exec `timeoutMs+5s`）；候选数 `providers.ts:509`（最多 7 个）。
- 复跑：读代码 + `grep -n "Date.now()" web-search/tools.ts`（只有 per-attempt 的 `ms`，无 budget）。
- 修法：进循环前 `const deadline = Date.now() + (config.maxTotalMs ?? 120_000)`，每轮 `Math.min(timeoutMs, deadline - Date.now())`，到点就 `break` 并把已有 attempts 报出来。
- 值得做/风险：值中（人已经按 Esc 的时候 `signal` 能救，但没有 signal 的 MCP 客户端只能等），风险低。

### F13 — P3 — `pi-web-search-local` 的 tarball 漏 `CHANGELOG.md`
- 锚点：`web-search/package.json:8-18`（`files` 无 `CHANGELOG.md`）；对照其余 4 包（mcp 4 文件含 CHANGELOG、kit/context-meter/reload-queue 都含）。
- 复跑：`cd web-search && npm pack --dry-run 2>&1 | sed -n 1,20p` → 13 个文件里没有 CHANGELOG.md。
- 修法：`files` 加 `"CHANGELOG.md"`；**同步改** `.pi/plans/monorepo-20261206/pkgjson-expected/web-search.json`（gate.sh:107 会与基线逐字比）。
- 值得做/风险：值低，风险低（改基线快照即可）。

### F14 — P3 — mcp-stdio-server README 的假前提（web-search 没有 `test/npm-install.test.mjs`）
- 锚点：`mcp-stdio-server/README.md:40`；`ls web-search/test/` → `cli-exit-codes / keyring / mcp-server / project-config-trust / web-search`。
- 复跑：`ls web-search/test/ | grep npm-install; echo rc=$?`（rc=1）。
- 修法：改成「`pi-wechat-gateway/test/npm-install.test.mjs` 把这条写明了；web-search 侧靠 README 的发布顺序段」。
- 值得做/风险：值低，风险零。

### F15 — P3 — reload-queue README 说 17 条用例，实际 18
- 锚点：`pi-reload-queue/README.md:120`（「node --test，17 条：纯状态机 5 + 装配 12」）；实际 `test/queue.test.mjs` 5 + `test/pi-reload-queue.test.mjs` 13。
- 复跑：`cd pi-reload-queue && node --test 'test/*.test.mjs' 2>&1 | grep "^ℹ tests"` → `tests 18`。
- 修法：`17 条` → `18 条`、`装配 12` → `装配 13`。
- 值得做/风险：值低，风险零。

### F16 — P3 — kit README 的导出清单不全
- 锚点：`pi-plugin-kit/README.md:3-4`（列 9 个），实际 11 个导出（多 `mergeBatch`、`DEFAULT_LOG_MAX_BYTES`）。
- 复跑：`node -e "import('./pi-plugin-kit/index.mjs').then(m=>console.log(Object.keys(m).sort().join(' ')))"`。
- 修法：README 清单补两项（`mergeBatch` 还要补一句「两条消费方同调」的定位）；顺带 `package.json` description 也可提一句 batch。
- 值得做/风险：值低（但 kit 是发布面，导出清单=API 清单），风险零。

### F17 — P3 — web-search 的死代码 / 死元数据一束
- 锚点：`web-search/bin/browserfetch.mjs:62`（`const target = ...` 无引用，`positional()` 才是真的）、`web-search/providers.ts:48`（`Provider.docs` 零消费者）、`web-search/package.json` `exports["./tools"]`（仓内零 import）、peerDep `@earendil-works/pi-ai`（`grep -rn "pi-ai" web-search/` → 只 package.json 命中）、`engines: >=22.18.0`（仓根与其余 4 包都是 `>=22.19.0`）。
- 复跑：`grep -n "target\b" web-search/bin/browserfetch.mjs`（只有 :62 与对象字面量的 `target:` 键）；`grep -rn "\.docs" web-search/ --include=*.ts`（空）。
- 修法：删 `:62`；`docs` 要么在 `web_providers list` 里用上要么删字段；`pi-ai` peer 删掉；`engines` 对齐 `>=22.19.0`（`exports["./tools"]` 若是对外承诺就留着并在 README 写一句）。
- 值得做/风险：值低，风险低（`docs` 删除要改 7 个 provider 字面量，机械）。

### F18 — P3 — reload-queue 的审计：`catch {}` + 无轮转，且 `agentDir` 解析又写一份
- 锚点：`pi-reload-queue/extensions/pi-reload-queue.ts:43-51`（`catch {}`、无 `rotateLog`、`PI_CODING_AGENT_DIR || ~/.pi/agent` 手写）。
- 复跑：`sed -n 40,52p pi-reload-queue/extensions/pi-reload-queue.ts`。
- 修法：本轮**只记账**：① 复用 `pi-plugin-kit` 的 `agentDir()` + `rotateLog()`（本包尚未发 npm，加依赖代价最低）；
  ② 若坚持「本包只依赖宿主 API」，至少在注释里指向 kit 的同名实现，别让下一个人以为是新口径。
- 值得做/风险：值低（写盘量极小），风险低；但这是 Q5「该复用 kit 的」的第二处实证。

### F19 — P3 — CLI 无法设置 Bright Data 的 SERP zone
- 锚点：`web-search/bin/websearch.mjs:207-224`（`key` 分支固定 `kind="key"`）；`web-search/config.ts:551-566`（`saveCredential` 的 zone 分支只有 `index.ts:167` 一个调用点）。
- 复跑：`grep -n '"zone"\|zone' web-search/bin/websearch.mjs`（只有 help 里的 `BRIGHTDATA_ZONE` 文本）。
- 修法：CLI 加 `websearch zone <provider> <zone>`（照抄 `key` 分支 4 行，`saveCredential(p,"zone",v)`）+ help 一行。
- 值得做/风险：值中（纯 CLI 用户装 Bright Data 只能手改 `.env`），风险零。

### F20 — P3 — `bin/exec.mjs`：ENOENT 被讲成「网络故障」，abort 监听器不回摘
- 锚点：`web-search/bin/exec.mjs:17-40`（无 `proc.on("error")`；`:25-27` 每次调用往共享 signal 上加监听，`close` 时不摘）。
- 复跑：实测 Node 24 上 ENOENT 仍会发 `close`（`code=-2`），所以不会挂死：
  `printf 'import{spawn}from"node:child_process";const p=spawn("definitely-not-a-cmd",[],{stdio:["ignore","pipe","pipe"]});p.on("error",e=>console.log("error",e.code));p.on("close",c=>console.log("close",c))' > /tmp/s.mjs && node /tmp/s.mjs`
  → 但 `code=-2` 进 `runCurl` 后变成 `status 0` ⇒ 报「HTTP 0 (no HTTP response — network/DNS/TLS/timeout)」，把「curl 没装」讲成网络问题。
- 修法：加 `proc.on("error", e => resolve({stdout, stderr: stderr || e.message, code: -1, killed}))`；`close` 时 `options.signal?.removeEventListener("abort", kill)`；
  `runCurl` 里 `code<0` 直接按「执行失败」抛（带 stderr）。
- 值得做/风险：值低中（诊断准确性），风险低。

### F21 — P3 — mcp-stdio-server 有两个未覆盖分支（关闭时半条消息 / 输入流报错）
- 锚点：`mcp-stdio-server/index.mjs:166-169`（`buffer.trim()` 最后补发一次）；`index.mjs:155`（`for await (const chunk of input)` 无 try/catch，输入流 error 会直接抛出 `serveStdio`）。
- 复跑：`grep -n "buffer.trim()\|StringDecoder" mcp-stdio-server/test/stdio-server.test.mjs`（用例只喂完整行，末尾不带 `\n` 的场景零覆盖）。
- 修法：补两条用例（① 最后一行不带 `\n` 也要回包；② `input` 先 `error` 再 `end` 时 `serveStdio` 不抛、把在途请求 settle 掉）；若决定「输入流报错就崩」，在注释里写明并让 web-search/wechat 的顶层 `await` 有 `catch` 打印一行。
- 值得做/风险：值低（骨架已上线且稳定），风险低。

### F22 — P3 — `peerDependencies: ">=1.0.0"` 的下限未验证
- 锚点：`pi-reload-queue/package.json:71-73`、`context-meter/package.json:63-65`（都用 `>=1.0.0`）；用到 `registerShortcut`、`agent_settled`、`AgentToolResult.terminate`、`sendUserMessage({expandPromptTemplates})`、`ctx.getContextUsage()`。
- 复跑：本机只有 1.8.0（`node -e "console.log(require('./node_modules/@earendil-works/pi-coding-agent/package.json').version)"`），无 1.0.0 可比 ⇒ **未验证**。
- 修法：把两个包的 peer 下限抬到「这些 API 真实存在的版本」（若拿不到旧版 d.ts，就写 `>=1.8.0`，与本机对拍过的版本一致），并在 CHANGELOG 记一行「下限按实测版本收紧」。
- 值得做/风险：值中低（装到旧宿主才会暴露），风险低。

---

## 分问题小结（对应 lane 任务 1-5）

- **Q1 死分支/名不副实**：核销表 22 条里 ❌ 6 条、⚠️ 3 条。产品级死导出 2 个（`kit.once`、`kit.DEFAULT_LOG_MAX_BYTES`）；
  死字段 1 个（`Provider.docs`）；死代码 1 处（`browserfetch.mjs:62`）；「只在测试里成立」的参数 2 个
  （`ContextMeterOptions.thresholds`、`crossed()` 的 `thresholds` 形参在产品路径始终取默认值）。
- **Q2 错误处理**：静默 catch 共 12 处（kit 7 / web-search config 5 / reload-queue 4 / 略），全部有「失败只少一次动作」的注释支撑 ⇒ 不作为 finding；
  真正的问题是 F1（`sendUserMessage` 的 catch 语义）与 F20（ENOENT 被讲成网络故障）。
  无超时 await：`web-search` 每个 curl 都有 `--max-time` + exec timeout（`client.ts:124-133`），`secret-tool` 有 5s 上限
  （`config.ts:96-100`），`browserfetch` 有 `timeoutMs+15s` 硬定时（`:139`）⇒ 唯一缺口是**跨候选无总时限**（F12）。
- **Q3 宿主 API 漂移**：**零漂移**。逐个核过：`ExtensionAPI.registerCommand/registerTool/registerShortcut/exec/sendUserMessage`、
  `on("agent_end"/"agent_settled"/"session_start"/"session_shutdown")`、`ctx.isIdle/reload/getContextUsage/model.contextWindow/ui.setStatus/ui.notify` 全部在
  `dist/core/extensions/types.d.ts`（行号见 F1/F3 与核销表 #9/#19）。硬编码宿主上限：**没有**（`context-meter` 连窗口都不持有；
  web-search 的 60s/2 万字符/4 万字符都是本包策略值）。
- **Q4 发布面**：`dependencies` 与源码 import 一致（web-search 的 `jiti` + `mcp-stdio-server` 都有真实 import，
  `mcp-stdio-server` 已在 npm 0.1.0 ⇒ 装得上）；`files` 唯一漏项是 web-search 的 `CHANGELOG.md`（F13）；
  `main` 只有 reload-queue/context-meter 没有（都用 `exports`，可接受）；reload-queue 从未发 npm，但 tarball 8 文件自洽、
  `import` smoke rc=0、无 `dependencies`（只 peer 宿主）⇒ 独立安装**结构上可行**（真安装态未跑，见 F22）。
- **Q5 跨包重复**：3 处该复用 kit —— `once`（F9）、`DEFAULT_LOG_MAX_BYTES`/轮转口径（F10）、`agentDir` 解析（F8 + F18）；
  `mcp-stdio-server` 与 `context-meter` 零 fs 代码 ⇒ 无重复。

## 本轮跑过的命令（可复跑）

```bash
# 用例（全绿）
cd mcp-stdio-server && node --test 'test/*.test.mjs'      # 14 pass
cd pi-plugin-kit   && node --test 'test/*.test.mjs'      # 23 pass
cd pi-reload-queue && node --test 'test/*.test.mjs'      # 18 pass；npx tsc --noEmit -p tsconfig.json rc=0
cd web-search      && node --test 'test/*.test.mjs'      # 45 pass
cd context-meter   && node --test 'test/*.test.mjs'      # 13 pass
# 发布面
for d in mcp-stdio-server pi-plugin-kit pi-reload-queue web-search context-meter; do (cd $d && npm pack --dry-run); done
for p in mcp-stdio-server pi-plugin-kit pi-web-search-local pi-context-readout pi-reload-queue; do npm view $p version; done
# 宿主符号
grep -rn "sendUserMessage\|registerShortcut\|getContextUsage\|agent_settled" node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts
```
