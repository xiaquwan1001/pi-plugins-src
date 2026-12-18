# L0/L1 功能重叠评估（capability-overlap-20261218）

**范围**：只读调研（未改任何源文件）。基线实测：`node tools/boundary-gates.mjs g5` ⇒
`G5 capabilities=11 violations=0`；`bash tools/verify.sh` ⇒ 12 腿全 PASS（本文件写完时的仓状态）。
行号均为 2026-12-18 实测；行数 = `wc -l`。

## 0. 实测基线（可复现）

| 事实 | 命令 | 结果 |
|---|---|---|
| G5 绿 | `node tools/boundary-gates.mjs g5` | `capabilities=11 violations=0` |
| verify 12 腿全绿 | `bash tools/verify.sh` | `SUMMARY pass=12 skip=0 fail=0 mode=fast` |
| taskboard 用例 | `cd pi-taskboard && node --test 'test/*.test.mjs'` | `tests 103 pass 103 fail 0` |
| peer-agent 用例 | `cd pi-peer-agent && node --test 'test/*.test.mjs'` | `tests 61 pass 61` |
| handoff 用例 | `cd pi-agent-handoff && node --test 'test/*.test.mjs'` | `tests 139 pass 133 fail 0`（6 skip=环境） |
| mailbox 用例 | `cd pi-mailbox && node --test 'test/*.test.mjs'` | `tests 141 pass 141` |
| registry 用例 | `cd pi-session-registry && node --test 'test/*.test.mjs'` | `tests 25 pass 25` |

⚠️ **已过期 legacy（零风险可立即收紧）**：`pi-mailbox/src/presence.mjs` 共 11 行，全文只有
`export { pidAlive, PRESENCE_REQUIRED, listPresence, readPresence } from "pi-session-registry/lib"`（presence.mjs:11）。
`grep -n "function pidAlive" pi-mailbox/src/presence.mjs` 无命中 ⇒ G5 `pid-alive` 的 pattern
`/function\s+pidAlive\s*\(/` **已不再命中**，但 `tools/boundary-gates.mjs` 的 `pid-alive.legacy` 与
`docs/capabilities.md:47` 仍登记它。棘轮可只收紧。

---

## 1. 逐项重叠清单（实测，不凭注释）

### 1.1 `audit-log`（owner: `pi-plugin-kit/index.mjs`）

| 实现 | 位置 | 行为 |
|---|---|---|
| kit | `pi-plugin-kit/index.mjs:215 appendAuditLine(file, fields, {maxBytes, now})` | mkdir → `rotateLogUnique:151` → `appendFileSync(JSON.stringify({ts, ...fields})+"\n")`；**不注入 pid**；失败返回 `false` |
| mailbox | `pi-mailbox/src/log.mjs:94 logLine(kind, fields, root)`（99 行 append） | mkdir → `rotateLog:40`（唯一名）→ JSONL `{ts, pid: process.pid, ...fields}`；**强制注入 pid 且在第 2 位**；失败吞掉，返回 `void` |
| wechat | `pi-wechat-gateway/src/gateway.ts:355 realDeps` 内闭包 `log`（359-364，361 行 append） | mkdir → append `{ts, kind, ...fields}`；**完全没有轮转**（`grep -rn "rotate\|LOG_MAX" pi-wechat-gateway/src/*.ts` 无命中） |

差异：① 字段注入（pid / kind）；② **wechat 无轮转** ⇒ 改走 kit `appendAuditLine` 会新增 `<logFile>.*` 轮转文件（行为变化，需 `opts.maxBytes` 显式禁掉或接受）；③ 失败语义 false vs void（mailbox `logLine` 调用方不看返回值，可忽略）。G5 命中点：mailbox log.mjs 命中 `fs.appendFileSync(...JSON.stringify({ ts:` 与 `function rotateLog(`。

### 1.2 `log-rotate`（owner: kit）

- kit：`rotateLog:114`（单代 `.1`）与 `rotateLogUnique:151`（`.pid` + 7 天 prune，`pruneRotatedLogs:182`）。
- mailbox：`pi-mailbox/src/log.mjs:40 rotateLog(file, maxBytes=2MiB, now)` + `pruneRotated:66`，保留期 `ROTATED_KEEP_MS = 7 * 86_400_000`（log.mjs:22）——**与 kit `rotateLogUnique` 同形同常量**（kit 注释 index.mjs:125-127 自认「同语义」），但**签名不同**（mailbox 第 3 参是 `now`，kit 第 3 参是 `keepMs`）。
- 结论：**语义一致**，唯一差别是参数位次（直接改名转出会静默改变 `now` 的含义）。

### 1.3 `pid-alive`（owner: kit）

| 实现 | 位置 | 行为 |
|---|---|---|
| kit | `pidAlive:295(pid, start)` | 读 `/proc/<pid>/stat` 取 starttime；`EACCES`/`EPERM` ⇒ `true`；`ENOENT` 且无 `/proc` ⇒ `killProbe:272`（EPERM **与 EACCES** 都算活）；传了 `start` 且不匹配 ⇒ `false` |
| registry | `pi-session-registry/src/registry.mjs:92 pidAlive(pid)` | 只 `process.kill(pid, 0)`；**只认 EPERM**（无 EACCES）；**不看 /proc、无 start 参数**；`readProcStart:108` 另函数；`listLivePresence:172` 在调用点自己比对 procStart（190-206：`actual===undefined` ⇒ 不杀） |
| mailbox | presence.mjs:11 纯转出 registry ⇒ **已不是实现** | — |

差异（实测 3 处）：① EACCES 在 kit 算活、registry 算死；② kit 在无 `/proc` 平台回退 `kill(0)`，registry 直接靠 kill；③「给了 start 但读不到 actual」时 kit 按活、registry 在调用点也按活（可对齐），但**合并后 `pidAlive` 会变成 2 参**，registry 的 `collectPresenceGarbage:468`（`isAlive = pidAlive`）与 `listLivePresence` 两个调用点都要改。

### 1.4 `atomic-rename`（owner: kit）

| 实现 | 位置 | 行为 |
|---|---|---|
| kit | `writeJsonAtomic:85` | tmp `<file>.<pid>.tmp`；`JSON.stringify(value,null,2)+"\n"`；**无 fsync**；失败返回 `false` 并清 tmp；`opts.mode` 可选（不传沿用 umask） |
| mailbox | `contract.mjs:59 atomicWriteJson` | tmp `<file>.tmp.<pid>.<rand>`；**单行** JSON；**默认 0o600**；`fsyncDir:81`；失败 **throw** 并清 tmp |
| registry | `registry.mjs:308 writePresenceJsonAtomic`（**逐字同形 mailbox**，含 `fsyncDir:330`、0o600、throw） | 但 **G5 `atomic-rename` pattern 不命中**（pattern 只列 `writeJsonAtomic|atomicWriteJson|writeAtomic|writeJson`）⇒ **第 3 份未被登记** |
| taskboard | `pointer.mjs:205 writeAtomic(file, content)` | tmp `<file>.tmp-<pid>-<Date.now()>`；**文本**（非 JSON）；`mode:0o644`；`mkdir 0o700`；无 fsync；不 catch（会抛且不删 tmp） |
| 未登记第 4 份 | `web-search/config.ts:552-562` 内联 tmp+rename+0o600 | 无函数名，G5 不命中 |

差异：fsync 有/无、默认 mode、**内容格式（pretty JSON / 单行 JSON / 纯文本）**、失败态（false vs throw）、目录 mode。⇒ 不能把三者直接并成 kit `writeJsonAtomic`。

### 1.5 `duration-parse`（owner: kit）

- kit `parseAfter:332(raw, now=new Date())` → **Date**；接受中文/英文/全角/前导 `+`；认不出 **throw**。
- taskboard `boot.mjs:706 parseDurationMs(text)` → **number(ms)**；只吃 `^(\d+)(s|m|h|d)$`（大小写不敏感，无空格、无中文）；认不出 **null**；`Number.isSafeInteger` 守卫。
- 调用点：`boot.mjs:920`（`--desktop-grace`，报 `BOOT_EXIT_CONFIG`=boot.mjs:28）、`boot.mjs:982`（`--wait-ready`）。用例：`boot.test.mjs:976-978`（`60s`→60000、`5m`→300000、`nope`→null）。

### 1.6 `hub-endpoint`（owner = 目标 `pi-hub-client/index.ts`，**不存在**）

| 实现 | 签名/返回 | 差异 |
|---|---|---|
| handoff `providers/hub.ts:87` | `(env)` → `{url, token, tokenSource}` | configDir 用 `os.homedir()`（hub.ts:71-73，**不读 env.HOME**）；`PI_HUB_URL` 只 `replace(/\/+$/,"")`；listen.json 端口非法 ⇒ `undefined`。HTTP：`hubCapability:135`、`hubSubmit:172`——**无超时、无 AbortSignal、无掉 `from` 重试**；401 ⇒ `unauthorized`；错误信封取 `body.error` |
| peer `transports/hub.mjs:87` | 同上 | configDir 支持 `env.HOME`（hub.mjs:62-70）；**HTTP 层不同**：`HUB_TIMEOUT_MS=60_000` + `AbortSignal.timeout`、`hubSpawn:229` 对 `from_not_found`/`old_busy` **掉 `from` 重试**（229-260）、`readBody:123` 非 JSON ⇒ `hub_unreachable`、401 ⇒ `hub_unreachable`，reason 词表 snake_case |
| taskboard `boot.mjs:730` | `({env, port, configDir})` → `{url, token, tokenSource, **port**}` | 支持 **port 覆盖**；`PI_HUB_URL` 走 `new URL()` 拆 host/path 并可覆写端口，解析失败回退原串；自带 `hubRequest:773`（默认 5000ms） |
| lease `pi-auto/src/units/lease/index.ts:66 resolveLeaseEndpoint` | `(env)` → `{url, token}` | **严格门槛**：必须 `PI_HUB=1` 且 `PI_HUB_URL`+`PI_HUB_TOKEN` 都有；**不读 listen.json**、只接受 http(s)；供心跳定时器用（安全阀） |
| （不合并）`pi-hub-status/src/status.ts:53 resolveHubTarget` | `PI_HUB_HOST`/`PI_HUB_PORT` 监听面 | 有意不合并（docs/ownership.md:195、CAPABILITIES 注释） |

**C33 实测**（`contract-check.mjs:1487-1650`）：只对拍 **handoff ↔ peer-agent 两份**，**12 组夹具**
（默认回环 / attach 回退主 token / 0.0.0.0 / :: / ::1 / 缺 host / 空对象 / PI_HUB_URL 优先 / 窄令牌优先 /
空白窄令牌 / 只有 URL / 端口非法），并核对 `minBriefChars/maxBriefBytes = 40/32768`。
**taskboard、lease 不在 C33 内**（`grep -n "resolveHubEndpoint" contract-check.mjs` 只有 handoff/peer）。

⇒ 「4 份同形」**不成立**：同形的是 2 份（已对拍）；taskboard 是超集（多 `port` 覆盖/返回 `port`/options 签名）；lease 是子集（自带门槛、无 config 回退）；status 有意不合并。

### 1.7 `source-gate`（owner = 目标 `pi-source-gate/index.ts`，**不存在**）

| | `pi-peer-agent/src/policy.mjs` | `pi-taskboard/src/pump.mjs` |
|---|---|---|
| 解析 | `parseAllowDocument:87` → `{defaultEnabled, workspaces, **problem?**}`（失败带码：`allow-version` 等，policy.mjs:89-107） | `parseAllowDocument:49` → 失败 `closedAllow():44` 只有 `{defaultEnabled:false, workspaces:{}}`（**无 problem**） |
| 判定 | `allowWorkspace:114(allow, cwdReal)` — **调用方负责 realpath**；`sourceAllowed:125` 加 `UNATTENDED_SOURCES` 与 `explicitAllow` | `workspaceAllowed:74(allow, cwd)` — **内部 `fs.realpathSync`**，失败保留原串 |
| 文件解析 | `resolveAllowFile` 在 **spawn-api.mjs:73**（不在此文件） | `resolveAllowFile:37`，多认一个 `PI_TASKBOARD_ALLOW_FILE`（优先级在 `PI_SPAWN_ALLOW_FILE` 之后） |

**用例锁定**：`pi-peer-agent/test/policy.test.mjs:132-156` 断言 `assert.ok(parsed.problem)` 且
`assert.deepEqual(parseAllowDocument({version:1,defaultEnabled:false}), {defaultEnabled:false,workspaces:{}})`
（多一个 `problem:undefined` 键就会红）；`pump.test.mjs:141-150` 同样 `deepEqual` 精确 `{defaultEnabled,workspaces}`。
⇒ 单函数无法同时满足两份 `deepEqual`：合并必须让 pump 侧保留一行薄适配（剥 `problem`）或改这两条断言。

---

## 2. 逐项归属建议（选项 A/B/C/D）

> 口径来自 docs/capabilities.md §2 四条规则：① 一个行为一个定义文件、G5 legacy 只许收紧；② 插件只 import
> toolkit；③ toolkit 只导出函数；④ **跨进程边界才允许「契约+对拍」**，包内/进程内共享一律 import。
> 关键判据：**这两份实现之间是否隔着进程/发布边界**。

| 能力 | 建议 | 理由（实测） |
|---|---|---|
| **audit-log** | **mailbox：C**；**wechat：A** | mailbox `log.mjs` 在 `pi-mailbox/contract` 模块图里（`contract.mjs:35 export { rotateLog, LOG_MAX_BYTES } from "./log.mjs"`，对外纯 Node 面）⇒ 走 C：登记永久例外 + **补对拍门**（见 §4 阴性控制）。wechat 已 `dependencies: pi-plugin-kit 0.6.1`（wechat/package.json:48）⇒ 走 A，一行转出 + 显式 `maxBytes` 决定要不要轮转 |
| **log-rotate** | **C（与 audit-log 同一个决定）** | mailbox 的 `rotateLog` 与 kit `rotateLogUnique` 同形同常量；**不要**改名转出（第 3 参 `now` vs `keepMs` 会静默改义）。C + 对拍 |
| **pid-alive（registry）** | **D（保持零依赖）** 或 **A'（kit 新增 `procStart` 比对参数，registry 薄转出）** | 见下方专项 |
| **pid-alive（mailbox presence.mjs）** | **立即收紧 legacy**（不再是实现，选项 = 删 legacy 条目） | 实测已纯转出 |
| **atomic-rename** | **mailbox/registry：C**；**taskboard pointer：A（但需 kit 先加 `writeFileAtomic` 导出）**；**web-search：A 或登记** | 见 §2 与 §3 |
| **duration-parse** | **A（kit 新增严格版 `parseDurationMs`，taskboard 薄转出）** | 直接复用 `parseAfter` 会放宽接受集（中文/全角/`150min`）+ 改失败口径 ⇒ 行为变化；新增一个严格导出零行为变化 |
| **hub-endpoint** | **B（新建 L1 `pi-hub-client`）**，但**只搬 resolver 家族**，HTTP 客户端分阶段 | 2 份真同形 + C33 已有对拍基线；lease/taskboard 需要 port 与严格门槛，接口必须留 opts |
| **source-gate** | **B（L1 `pi-source-gate`）**，前置一步：先补对拍门固定差异 | 跨包（peer-agent ↔ taskboard）且**二者互相不能 import**（规则 ②，插件只 import toolkit）⇒ 只能 L1 或 L0；`allow.json` 是跨进程文件契约（`.pi/agent/state/auto/takeover/allow.json`）故 L1 合适 |

### 专项 1：`pi-session-registry` 的 pidAlive/readProcStart 该不该改依赖 kit？

- **事实**：`registry.mjs` 只 import `node:fs/os/path`（registry.mjs:21-23）；但 `pi-session-registry/package.json`
  **已经** `dependencies: pi-plugin-kit 0.6.1`（给 `extensions/pi-session-registry.ts:24` 用）。所以「零依赖」指的是
  **`./lib` 入口在纯 Node 下可 import 而不拉宿主/kit**（registry.mjs:5 注释），不是包级零依赖。
- **改依赖 kit 的代价（实测链条）**：`pi-mailbox/src/presence.mjs:11` 与 `contract.mjs:24` 已转出
  `pi-session-registry/lib`；`pi-mailbox/package.json:64` 因此新增了 `pi-session-registry: 0.1.0`。
  → 若 registry 的 `./lib` 再 import kit，**`pi-mailbox/contract` 这个对外纯 Node 面就会传递依赖 kit**，
  等于用「曲线方式」破掉 2026-12-07/11 的零 kit 出口裁定（而 `pi-hub` 等仓外消费者是否装了 kit 不可控）。
- **结论**：**保持 registry 零 kit（D）**。若坚持合并，必须先裁定「mailbox 契约出口是否允许依赖 kit」——
  这两项其实是**同一个决定**（一个开关同时决定 pid-alive、log-rotate、atomic-rename 三个例外）。
- **另一个真问题**：仓内已出现「`pi-mailbox/contract` 零 runtime 依赖」与
  `pi-mailbox/package.json:63-64` 有 `pi-session-inject`/`pi-session-registry` 两个运行时依赖的**口径不一致**。
  需要用户裁定是「零 kit 依赖」还是「零依赖」。

### 专项 2：mailbox 契约出口的 3 处重叠（contract / presence / log）

- `presence.mjs`：**已解决（转出 registry）**，只剩删 legacy。
- `contract.mjs:59 atomicWriteJson` + `log.mjs:40 rotateLog`：建议 **C（永久例外 + 对拍门）**，理由：它们位于
  跨进程/对外发布面（`exports["./contract"]`，contract.mjs:14 明写「被纯 Node 直接 import」），符合规则 ④ 的
  「跨进程边界才允许契约+对拍」；对拍门应把 mode 默认 0o600、fsync、异常路径、轮转唯一名/保留期都固化。
- **例外清单必须显式写死**：mailbox 例外 2 项（atomicWriteJson、rotateLog）+ registry 的
  `writePresenceJsonAtomic`（当前 G5 漏网，第 3 份）—— 要么登记为同例外，要么把 pattern 补上
  `writePresenceJsonAtomic` 后**先登记 legacy**（违反「棘轮只许收紧」→ 所以正确顺序是：先在 docs 裁定例外，
  再补 pattern，再以 owner 名义加进 `owners` 而不是 legacy）。

### 专项 3：hub-endpoint 四份是否同形 → 建 `pi-hub-client` 的接口建议

- 结论：**建 B（`pi-hub-client`），但只做「端点解析 + 鉴权头 + 常量」这一层**；HTTP（`hubCapability`/`hubSubmit`/
  `hubProbe`/`hubSpawn`/`hubRequest`）**先不搬**，因为实测差异是**语义性**的（超时/Abort、掉 `from` 重试、
  401 词表、非 JSON 体），且 G5 目前只机检 resolver。
- 最小导出建议（保持 taskboard 的 `port` 需要、lease 的严格门槛作为自己的 wrapper）：
  ```ts
  export type HubEndpoint = { url: string; token: string; tokenSource: "PI_HUB_TOKEN" | "config-file" | "none"; port?: number };
  export function hubConfigDir(env?): string;               // PI_HUB_CONFIG_DIR > ~/.config/pi-hub
  export function normalizeHubHost(host?): string;           // 0.0.0.0/:: -> 127.0.0.1，IPv6 加括号
  export function resolveHubEndpoint(env?, opts?: { port?: number | null; configDir?: string }): HubEndpoint | undefined;
  export function authHeaders(endpoint: { token: string }): Record<string, string>;
  export function isLocalEndpoint(url: string): boolean;     // 仅 handoff 需要（kickoff 指针回退）
  export function hubManaged(env?): boolean;                 // PI_HUB=1
  export const DEFAULT_HUB_PORT = 6768;
  ```
  迁移映射：handoff `hub.ts:87` 去 `configDir`/`normalizeHost` 改转出；peer `hub.mjs:87/62/73` 同；
  taskboard `boot.mjs:730` 变成 `resolveHubEndpoint(env, { port, configDir })`（保留返回的 `port` 字段做提示文案
  与 `hubConfigDir` 导出）；lease 保留 `resolveLeaseEndpoint`（严格门槛）但其内部可调 `hubConfigDir`。
  常量 `HUB_MIN_BRIEF_CHARS(40)`、`HUB_TIMEOUT_MS(60_000)`、`kindForSource` 建议**留在 peer-agent**
  （C33 直接 import peer 的，搬迁会改 C33 与 3 处引用）。

### 专项 4：source-gate 是否值得独立包

- 差异实测 3 处（problem 字段、realpath 归谁、`PI_TASKBOARD_ALLOW_FILE`）→ **值得**，但顺序是：
  先把 3 处差异固化成对拍门（否则迁移会顺手改行为），再建 L1 `pi-source-gate`（零依赖 .mjs + .d.mts，照
  `pi-session-inject` 的形状），导出：`parseAllowDocument`（带 `problem`）、`allowWorkspace(allow, cwdReal)`、
  `resolveAllowFile(env, opts?)`、`sourceAllowed`。pump 侧保留 `workspaceAllowed` 薄适配（内部 realpath +
  剥 `problem`）与 `PI_TASKBOARD_ALLOW_FILE` 覆盖 → 2 条 `deepEqual` 断言不用改。
- 「并入已有包」不可行：taskboard 不能 import peer-agent（规则 ②），peer-agent 也不该为 taskboard 的需求扩面。

### 专项 5：taskboard 的 `parseDurationMs` 与 `writeAtomic` 迁移风险

- `parseDurationMs`（boot.mjs:706）：直接换 `parseAfter` ⇒ 接受集变宽（`1 小时`、全角、`150min`）、失败从
  `null` 变 `throw`、丢 `isSafeInteger`。**建议 kit 增严格导出 `parseDurationMs(text) → number | null`**，
  taskboard 薄转出；用例 `boot.test.mjs:976-978` 原样绿，总用例 103 不变。
- `writeAtomic`（pointer.mjs:205）：**kit 无等价导出**（kit 只写 JSON pretty，pointer 写 Markdown 文本 + 目录 0o700 +
  文件 0o644）。直接替换 = 把 .md 变成 JSON 包装 = 破 `pointerCommand` 的 check/dry-run diff 与生成块测试
  （`test/features.test.mjs:22,189-241` 覆盖 dry-run/write/check/malformed/MISSING；`321-327` 覆盖
  `renderPointerBlock` 确定性）。**建议 kit 增 `writeFileAtomic(file, text, {mode, dirMode})`**，pointer 薄转出并保留
  `mode:0o644`/`dirMode:0o700` 显式传参；验收 = 103 用例全绿 + `pointerCommand(...,"check")` 字节一致。
  注意 kit 的 `writeJsonAtomic` 是 `JSON.stringify(...,null,2)+"\n"`，与 pointer 的文本写入**不可互换**。

---

## 3. 优先级与批次（可独立派发的 lane）

基线：G5 绿、verify 12 腿绿、各包用例数见 §0（改测试数必须同步 `registry.tsv` summary，否则 release-face 门红）。
⚠️ 另一个 worker 正在发版：**本文件的 lane 不碰 CHANGELOG/tag/npm 发布**；
凡是要改 `registry.tsv` / `package-lock.json` / `catalog.json` 的 lane（B、C）需与发版 lane 串行或显式交接文件所有权。

### Lane A（可立即做，低风险，文件互斥：只动 boundary-gates + docs + wechat）
1. **A1 收紧 G5**：`tools/boundary-gates.mjs` 删掉 `pid-alive.legacy` 里的 `pi-mailbox/src/presence.mjs`；
   `docs/capabilities.md:47` 同步改为「已转出，legacy 空」。写面：2 文件。
   验收：`node tools/boundary-gates.mjs g5` 仍 `violations=0`；capabilities 仍 11 条。
2. **A2 wechat audit-log → kit**：`pi-wechat-gateway/src/gateway.ts:355-364` 改调 `appendAuditLine(logFile, {kind, ...fields}, {maxBytes})`；
   决定 `maxBytes` 是否真启用轮转（现状无轮转 ⇒ 建议显式 `Number.MAX_SAFE_INTEGER` 保持行为，把「是否轮转」单独记）。
   写面：gateway.ts + 视需要 wechat test 加法。验收：wechat 用例数与基线一致（先 `cd pi-wechat-gateway && npm test` 取基线）；
   `grep -n "fs.appendFileSync" pi-wechat-gateway/src/gateway.ts` 无 JSONL 命中；G5 后把
   `audit-log.legacy` 的 `pi-wechat-gateway/src/gateway.ts` 删掉。
3. **A3 docs/src-gate 前置**：先在 docs/ownership.md 记 source-gate 的 3 处差异 + 裁定「零 kit 依赖 vs 零依赖」这一开关（需要用户裁定，属 `contact_supervisor` 级），不改代码。

### Lane B（新建 `pi-hub-client`，需要新 workspace 包接线；与 Lane A 文件互斥，可并行开工但**接线步骤串行**）
- 写面（新增）：`pi-hub-client/{package.json, index.mjs, index.d.mts, test/*.test.mjs, README.md, LICENSE, CHANGELOG.md}`；
  接线：根 `package.json` workspaces、`tsconfig.json` include、`scripts/ci-matrix.json`、`pi-plugins-ecosystem/catalog.json`
  （`node scripts/check-catalog.mjs --check` 双向全集）、`registry.tsv` 新行、`package-lock.json`（`npm install` 后自动）。
- 迁移写面：`pi-agent-handoff/src/providers/hub.ts`（保留 `isLocalEndpoint`/`hubManaged`/HTTP 或一并转出）、
  `pi-peer-agent/src/transports/hub.mjs`、`pi-taskboard/src/boot.mjs:723-771`、`pi-auto/src/units/lease/index.ts:66`。
- 验收：① `contract-check.mjs` C33 仍绿（可扩 3-6 组夹具到 taskboard 的 port 覆盖）；② `node tools/boundary-gates.mjs g5`
  的 `hub-endpoint.legacy` 从 4 条收紧到 ≤1（lease 若保留严格 wrapper）；③ 各包用例数 ≥ 基线；
  ④ `bash tools/verify.sh` 12 腿全绿（含新包的 `validate` 在 ci-matrix 里）；⑤ `npm run contract` 全 pass。

### Lane C（`pi-source-gate`，依赖 Lane A3 的口径裁定）
- 先加对拍门（优先加在 peer-agent 或 `pi-mailbox/bin/contract-check.mjs` 的 C 系列，命名 `C34`），再建
  `pi-source-gate`（零依赖 `.mjs` + `.d.mts`），再改 peer `policy.mjs`（转出 + 保留 `sourceAllowed`）与
  taskboard `pump.mjs`（转出 + 保留 `workspaceAllowed` 适配与 `PI_TASKBOARD_ALLOW_FILE`）。
- 写面：`pi-source-gate/*` + 上述 2 文件 + `pump.test.mjs`/`policy.test.mjs`（只允许「断言不变」）；
  接线同 Lane B（workspaces/tsconfig/ci-matrix/catalog/registry.tsv/lock）；G5 `source-gate.legacy` 清空。
- 验收：peer 61 + taskboard 103 用例不变绿；C34 绿；`g5 violations=0`。

### Lane D（taskboard 两项 → kit，需先加 kit 导出，与 Lane B/C 有 `pi-plugin-kit` 文件冲突风险）
- D1：`pi-plugin-kit/index.mjs` 新增 `parseDurationMs`（严格、`number|null`）与 `writeFileAtomic(file, text, {mode,dirMode})`；
  `boot.mjs:706` / `pointer.mjs:205` 改薄转出；G5 `duration-parse.legacy`、`atomic-rename.legacy` 各删一条。
- 写面：kit index.mjs + kit test（kit 用例数变化要同步 registry.tsv）+ taskboard 2 文件。
- 验收：taskboard 103 绿、kit 用例数基线只增不减、`node --test pi-taskboard/test/*.test.mjs` 的
  `tests 103 pass 103`、g5 legacy 收紧；`pointerCommand check` 字节一致。
- **D 与 B/C 对 `pi-plugin-kit/index.mjs` 有潜在冲突**（B 若让 hub-client 依赖 kit 则同文件），建议 D 单独串行。

**推荐先抽（P0）三项**：
1. **A1（G5 收紧 pid-alive/presence）** — 零代码风险、立刻让棘轮与真相同步（5 分钟）。
2. **A2（wechat audit-log → kit）** — 写面最小（1 个文件）、已有 kit 依赖、门禁可收紧 1 条 legacy。
3. **B（hub-endpoint → pi-hub-client）** — 重复度最高、已有 C33 对拍基线、可一次收紧 4 条 legacy（收益最大）。
> 需用户先裁定才能推进的两项：① 契约出口「零 kit 依赖 vs 零依赖」（决定 mailbox 3 条例外与 registry 是否可依赖 kit）；
> ② `pi-hub-client` 是否需要零依赖（若零依赖，`readJson` 也要自带，否则依赖 kit 会与 mailbox 例外口径纠缠）。

---

## 4. 风险与反例（看起来重复但**不该**合并）

1. **`pi-hub-status/src/status.ts:53 resolveHubTarget`**：`PI_HUB_HOST`/`PI_HUB_PORT` 是**监听面**口径
   （docs/ownership.md:192-196），与客户端 `PI_HUB_URL` 优先级不同，**有意不合并**，也不在 G5 pattern 里。
   合并会让「展示真实监听地址」变成「展示客户端会连的地址」。
2. **`pi-auto/src/units/lease/index.ts:66 resolveLeaseEndpoint`**：严格门槛（`PI_HUB=1` + 两个 env 齐 + http(s)）
   是**安全阀**（避免在非 hub 会话里起心跳定时器）。若改成 hub-client 的 resolver（带 listen.json 回退），
   会在普通会话里也起 lease 定时器 ⇒ 行为回归。
3. **handoff ↔ peer 的 HTTP 层**：`hubSpawn:229` 的掉 `from` 重试（`from_not_found`/`old_busy`）、
   `AbortSignal.timeout(60s)`、`readBody` 非 JSON 判 `hub_unreachable`、401 词表不同——**不是**重复，是两套
   失败语义。C33 只对拍 resolver + 常量；把 HTTP 也塞进 pi-hub-client 会改两份行为（handoff 侧加了重试会
   在 `from_not_found` 时静默丢血缘）。
4. **`pi-mailbox` 契约出口**：对外纯 Node 发布面（`exports["./contract"]`），2026-12-07/11 裁定零 kit。
   但**当下已经被自己松动**：`presence.mjs:11`/`contract.mjs:24` 转出 `pi-session-registry/lib`，
   `pi-mailbox/package.json:63-64` 新增两个运行时依赖 ⇒「零 runtime 依赖」的口径需要重新表述。
5. **`pi-session-registry/src/registry.mjs:308 writePresenceJsonAtomic`**：与 mailbox 的 `atomicWriteJson` 逐字同形，
   实为**第三份**，但目前 G5 不命中（函数名不在 pattern 里）。**不能**按棘轮加进 `legacy`（会扩大），
   要么先裁定为 mailbox 同例外、要么补 pattern 并把 owner 设计成「registry 自己」。
6. **`taskboard pointer writeAtomic`**：文本写 + `mkdir 0o700` + `mode 0o644`；用 kit `writeJsonAtomic` 替换会破
   Markdown 内容（JSON pretty 包裹）与权限语义。
7. **`web-search/config.ts:552-562` 内联原子写**：无函数名 ⇒ G5 漏网；且它写 `.env` 文本 + `chmod 0o600`。
   登记/收敛需要单独决定（不是本轮的 4 条 legacy 之一）。

### 阴性控制要点（证明「合并没改变行为」）

- **先对拍、后迁移**：每项用「同一夹具跑旧实现与新实现，输出逐字节/`deepEqual` 全等」的门，形式照 `C33`
  （`contract-check.mjs:1487`）；改动前先让它变红（临时把新实现改成错值），确认门有牙。
- `pid-alive`：夹具必须覆盖 `EPERM`/`EACCES`（可用 `process.kill(1,0)` 或 stub）、`ENOENT`、无 `/proc` 回退、
  `start` 匹配/不匹配/空串。合并后 `listLivePresence` + `collectPresenceGarbage` 的 2 个调用点各跑一次。
- `atomic-rename`：断言失败路径**零 `.tmp` 残留**（`readdirSync` 断言）、默认 mode（0o600 vs 进程 umask）、
  JSON 格式化（pretty vs 单行）、fsync 是否存在（stub `fs.fsyncSync` 计数）。
- `audit-log`：断言 JSONL 字段**顺序**（`ts` 首、`pid`/`kind` 位置）、2MiB 轮转产出文件名（`<file>.<pid>` vs `.1`）、
  保留期 prune（注入 `now`）。
- `duration-parse`：`60s/5m/nope` 三条（现有）+ 空白、全角、`+5m`、`150min`、`0s`、超大数（溢出）——先记录**当前**
  行为（窄口径）作为真值，迁移后必须保持。
- `source-gate`：`problem` 字段有无、`cwd` 不可 realpath 时两边的结果、`PI_TASKBOARD_ALLOW_FILE` 优先级。
- 门禁侧阴性控制：`tools/verify.sh` 的 G5 已有 `legs/a2-g5-negative.sh`（临时 root 注入 `sendUserMessage` 必红）；
  新增 legacy 收紧后要复跑该阴性控制，并确认 `docs/capabilities.md` 的 id 与 `CAPABILITIES` 一一对应
  （现在 11 个 id：message-inject/audit-log/log-rotate/pid-alive/duration-parse/schedule-handles/atomic-rename/
  hub-endpoint/presence-scan/source-gate/settle-dispatch）。

---

## 5. 建议直接派发的下一步（按优先级）

1. **P0 · Lane A1**：删 `pid-alive.legacy` 中 `pi-mailbox/src/presence.mjs` + 同步 `docs/capabilities.md:47`。
   验收：`g5 violations=0` 且 capabilities=11。写面 2 文件，独立可派。
2. **P0 · Lane A2**：`pi-wechat-gateway/src/gateway.ts:355-364` 的 `log` 改调 kit `appendAuditLine`
   （显式决定 `maxBytes`），收紧 `audit-log.legacy` 的 wechat 条目。验收：wechat 用例数不降、grep 无 JSONL 实现体。
3. **P0（需先裁定 1 个开关）· Lane B 前置**：向用户确认 ①「契约出口零依赖」的确切口径；② `pi-hub-client` 是否
   零依赖（自带 `readJson` 还是用 kit）。裁定后派发 `pi-hub-client`（接口见 §2 专项 3 的导出清单）+ 4 处迁移 +
   C33 扩展夹具，目标 `hub-endpoint.legacy` 4→0/1。
4. **P1 · Lane C**：先加 `C34` allow 判据对拍门（固化 `problem`/realpath/env 差异），再建 `pi-source-gate`，
   迁 2 处，`source-gate.legacy` 清空。前置：A3 的口径裁定。
5. **P1 · Lane D**：kit 增 `parseDurationMs`（严格）与 `writeFileAtomic`，迁 `boot.mjs:706`、`pointer.mjs:205`，
   taskboard 103 用例全绿。**单独串行**（与 kit 文件互斥）。
6. **P2 · 债务登记**：`web-search/config.ts:552-562` 内联原子写、`registry.writePresenceJsonAtomic` 的 G5 覆盖、
   mailbox 契约例外的对拍门（`atomicWriteJson`/`rotateLog`）——本轮只登记，不进代码。
