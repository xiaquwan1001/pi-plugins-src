# Research: 依赖库共享审计（lane B）—— 仓库 monorepo @ BASE 68977aa58a4933d795f7218eb15eec1ca6ee0bcd

## 0. 摘要

在 BASE `68977aa58a4933d795f7218eb15eec1ca6ee0bcd` 快照上复算（工作树有并发未提交改动，全部证据按 `git show BASE:<path>` 取证）：
`workspaces=24`、`sourceFiles=196`、`kitImports=67`、`kitFiles=70`、`internalDeps=40`、`pkgWithInternalDeps=20`、`crossWsImports=132`、`duplicateBasenames=17`。

**Verdict：PASS（共享库契约主体成立，无 P0）**。40 个内部依赖全部被实际 import 覆盖（0 未声明内部依赖、0 闲置内部依赖），全部为 caret 范围（0 精确 pin）；跨 workspace 的 import 全部指向 L0/L1，**0 条 L2→L2 直接 import**（规则 2 无违反，docs/capabilities.md:57），L1 之间无互引（0 环），`tools/boundary-gates.mjs g5` 在 BASE 上 `capabilities=21 violations=0`（tools/boundary-gates.mjs:738、:743）。剩余问题集中在 P1/P2：kit 内部 `homeDir` 未导出导致 3 处本地复写（含语义漂移）、7 处本地 `createHash("sha256")` 绕过 kit `sha256Hex`、mailbox `selfCheckMailbox` 直读 presence 原始文件（文档只登记 `/mailbox` 命令白名单）、`pi-session-integrity` 运行时复制 kit 的依赖边界绕行、以及 kit 版本下限三档漂移（`^0.6.7`/`^0.6.8`/`^0.6.9` 对实际 0.6.10）。

## 1. 方法与复算命令

- 度量脚本（仓根运行，只读）：`node .pi/plans/intrusion-sharing-split-audit-20261219/legs/measure-sharing.mjs`
  - 实测输出：`{"rev":"68977aa58a4933d795f7218eb15eec1ca6ee0bcd","workspaces":24,"sourceFiles":196,"kitImports":67,"kitFiles":70,"internalDeps":40,"pkgWithInternalDeps":20,"crossWsImports":132,"duplicateBasenames":17}`
  - 口径来自 `.pi/plans/intrusion-sharing-split-audit-20261219/legs/measure-lib.mjs`：`isSource` 排除 `*.d.ts/*.d.mts`、`node_modules|archive|dist|test|tests` 目录；`kitImports` 用 `["']pi-plugin-kit(?:\/[^"']*)?["']` 计字符串出现；`crossWsImports` 只计 `allWs.has(m[1])` 的**精确包名**匹配。
- BASE 快照复算（`git show`/`git ls-tree`，不读工作树）：
  - `git show 68977aa:package.json`（workspaces 24 个，根 `package.json:6-31`）
  - 逐包 `git show 68977aa:<ws>/package.json` 与逐源文件正则 `(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']` 交叉比对
  - `git archive 68977aa | tar -x -C /tmp/base && cd /tmp/base && node tools/boundary-gates.mjs g5` → `G5 capabilities=21 violations=0 root=/tmp/base`
  - 目录清单复算 duplicate basenames：`git ls-tree -r --name-only 68977aa | ... | awk -F/ '{print $NF}' | sort | uniq -d` → 17 个重名 basename（含 `paths.mjs`×5、`index.mjs`×5、`config.ts`×4 等）
- 口径说明（直接实测 vs 解释）：
  - `crossWsImports=132` 是精确包名匹配；含子路径的完整跨 workspace import 语句共 **140** 条（`pi-auto-core/contract` 1 条 + `pi-session-registry/lib` 7 条 = 8 条子路径未被度量脚本计入），差值与逐文件手算一致（direct evidence）。
  - `kitImports=67` 中 65 条是 import 语句，另 2 条是 `pi-session-integrity/src/core-loader.mjs:42`（`createRequire(corePath).resolve("pi-plugin-kit")`）与 `:44`（`path.join(dir,"node_modules","pi-plugin-kit")`）的字符串字面量（direct evidence）。
  - 路径行号均为 BASE 快照行号。

## 2. 依赖图 / 共享库消费总表（24 个包 × 依赖 × 实际 import × 口径）

分层口径来自 docs/capabilities.md:9-10（D1：L0 唯一库 `pi-plugin-kit`；L1 允许 caret 依赖 kit）、:16-32（L1 toolkit）、:34-38（L2 插件 = 只留编排）。

### 2.1 L0 / L1 库（7 个）

| 包（version） | package.json dependencies（行） | 实际 import（调用次数/文件数） | 口径核对 |
|---|---|---|---|
| `pi-plugin-kit` 0.6.10 | 无（L0 零依赖） | 被 20 个包消费；`kitImports=67`、`kitFiles=70` | L0 叶子；`index.mjs:17-45` 显式列名 barrel（39 个导出名） |
| `pi-session-inject` 0.1.1 | 无（`package.json` 无 dependencies） | 被 5 个包 import：handoff 2、mailbox 2、auto 1、auto-bg 1、auto-timer 1、reload-queue 1、undo 1（合计 9 次，perTarget=9） | 消费方全部声明 `^0.1.0`（实际 0.1.1） |
| `pi-session-registry` 0.1.6 | `pi-plugin-kit ^0.6.7`（package.json:61-62） | kit 2/2；被 mailbox 3、wechat 2、peer 1、taskboard 1 import `pi-session-registry/lib`（合计 7 次，全走子路径） | 子路径 `/lib` 在 exports 声明（`package.json` exports `./lib`→`./src/registry.mjs`） |
| `pi-hub-client` 0.1.6 | `pi-plugin-kit ^0.6.7`（package.json:45-46） | kit 1/1；被 handoff 1、hub-status 1、peer 1、taskboard 4（合计 7 次） | 4 个消费方均声明 `^0.1.4`（实际 0.1.6） |
| `pi-source-gate` 0.1.5 | `pi-plugin-kit ^0.6.7`（package.json:45-46） | kit 1/1；被 peer 2/2、taskboard 1/1（合计 3 次） | 消费方声明 `^0.1.4`（实际 0.1.5） |
| `pi-auto-core` 0.1.0 | `pi-plugin-kit ^0.6.9`（package.json:49-50） | kit 6/5；被 auto 33/15（含 `/contract` 1）、auto-bg 6/3、auto-timer 6/3（合计 45 次，perTarget=45） | `prime` 子路径 `/contract` 在 exports 声明；`auto-core` 不 import 任何 L2 |
| `mcp-stdio-server` 0.2.4 | 无（`package.json` 无 dependencies） | 被 wechat-gateway 3/1（dynamic import，`src/mcp.ts:196,206`）、web-search 1/1（合计 4 次） | 2 个消费方均声明 `^0.2.3`（实际 0.2.4）；不依赖 kit，与 docs/capabilities.md:31-33 一致 |

### 2.2 L2 编排包（17 个）

| 包（version） | dependencies（package.json 行） | 实际 import 目标：次数/文件 | 口径/备注 |
|---|---|---|---|
| `pi-auto` 7.0.1（npm 名 `pi-auto-unattended`） | kit ^0.6.9、session-inject ^0.1.0、auto-core ^0.1.0（:57-60） | auto-core 33/15、kit 5/5、session-inject 1/1（39 exact） | 三依赖全 caret、全被用；唯一 legacy `resolveLeaseEndpoint`（`src/units/lease/index.ts:66`） |
| `pi-auto-bg` 0.1.0 | auto-core ^0.1.0、kit ^0.6.9、session-inject ^0.1.0（:52-55） | auto-core 6/3、kit 1/1、session-inject 1/1（8） | 写路径全部经 `pi-auto-core` 转出（`src/store.ts:8` 导入 `writeJsonAtomic`） |
| `pi-auto-timer` 0.1.0 | auto-core ^0.1.0、kit ^0.6.9、session-inject ^0.1.0（:52-55） | 同 auto-bg：6/3、1/1、1/1（8） | 同上（`src/store.ts:20`） |
| `pi-agent-handoff` 0.13.12 | hub-client ^0.1.4、kit ^0.6.9、session-inject ^0.1.0（:64-67） | kit 7/7、session-inject 2/2、hub-client 1/1（10） | 0 L2→L2；`extensions/pi-subagents-support.ts:39` 用 kit `agentDir`/`expandHome` |
| `pi-mailbox` 0.13.1 | kit ^0.6.7、session-inject ^0.1.0、session-registry ^0.1.4（:61-64） | kit 6/6、session-registry 3/3（`/lib`）、session-inject 2/2（11） | 0 L2→L2；presence 读面纯转出（`src/presence.mjs:11`） |
| `pi-peer-agent` 0.6.9 | hub-client ^0.1.4、kit ^0.6.9、session-registry ^0.1.5、source-gate ^0.1.4（:65-69） | kit 5/5、source-gate 2/2、session-registry 1/1（`/lib`）、hub-client 1/1（9） | 4 个内部依赖全用、全 caret |
| `pi-taskboard` 0.3.10 | hub-client ^0.1.4、kit ^0.6.9、session-registry ^0.1.5、source-gate ^0.1.4（:63-67） | kit 13/13、hub-client 4/4、session-registry 1/1（`/lib`）、source-gate 1/1（19） | 消费最重；`src/pump.mjs:8-12` 全走共享库，薄适配保留 |
| `pi-reload-queue` 0.3.5 | kit ^0.6.7、session-inject ^0.1.0（:54-56） | kit 1/1、session-inject 1/1（2） | 0 L2→L2 |
| `pi-undo` 0.1.9（`pi-undo-stack`） | session-inject ^0.1.0（:49-50） | session-inject 1/1（1）；无 kit 依赖 | `extensions/undo.ts:16` 仅注入面；`src/undo.ts` 纯函数，无 fs/kit 需求（direct evidence） |
| `pi-file-write-guard` 0.5.7 | kit ^0.6.8（:61-62） | kit 2/2（2） | `src/glob.ts:4` 转出 kit `globToRegExp` |
| `pi-session-integrity` 0.10.9 | kit ^0.6.9（:65-66） | kit 4/4（4）+ 运行时解析 kit 1 处（`src/core-loader.mjs:42`） | 见 P2-1 依赖边界绕行 |
| `pi-wechat-gateway` 0.10.7 | @tencent-weixin/openclaw-weixin `2.4.10`、mcp-stdio-server ^0.2.3、kit ^0.6.7、session-registry ^0.1.4、qrcode-terminal `0.12.0`（:45-49） | kit 6/6、mcp-stdio-server 3/1、session-registry 2/2（`/lib`）（11） | 外部依赖 2 个精确 pin（非内部）；内部依赖 3 个全 caret |
| `web-search` 0.5.7（`pi-web-search-local`） | jiti ^2.4.2、mcp-stdio-server ^0.2.3、kit ^0.6.7（:25-28） | kit 1/1、mcp-stdio-server 1/1（2） | jiti 为运行时依赖（`bin/websearch.mjs:37-39`） |
| `pi-plugins-ecosystem` 0.3.21 | kit ^0.6.7（:62-63） | kit 1/1（1） | catalog.json 的 `requires` 与实际内部依赖逐包一致（脚本比对 0 差异，0 缺包） |
| `pi-project-rules` 0.2.1 | kit ^0.6.8（:60-61） | kit 2/2（2） | `src/engine.mjs` 转出 kit `sha256`/`canonicalJson` |
| `pi-hub-status` 0.2.4 | hub-client ^0.1.4（:54-55） | hub-client 1/1（1） | 只读展示；仍自读 `listen.json`/自 fetch（见 P2-2） |
| `context-meter` 0.7.0（`pi-context-readout`） | 无 dependencies | 0 跨 workspace import | 仅依赖宿主类型；`src/readout.ts:9-53` 纯展示计算，无 kit 可共享能力（direct evidence） |

### 2.3 依赖方向 / 循环 / 越层

- 跨 workspace import 目标分布（140 条语句）：`pi-plugin-kit` 65、`pi-auto-core` 45、`pi-session-inject` 9、`pi-session-registry` 7、`pi-hub-client` 7、`mcp-stdio-server` 4、`pi-source-gate` 3；**0 条指向 L2 插件**（`pi-mailbox`/`pi-taskboard`/`pi-peer-agent`/`pi-agent-handoff`/`pi-auto`/`pi-auto-bg`/`pi-auto-timer`/`pi-reload-queue`/`pi-wechat-gateway`/`pi-hub-status`/`pi-undo`/`pi-file-write-guard`/`pi-session-integrity`/`context-meter`/`web-search`/`pi-plugins-ecosystem`/`pi-project-rules` 均无被入边）→ 规则 2（docs/capabilities.md:57）无违反。
- L1→L1 互引：0（`git grep` 只在 README 命中），图呈 DAG：L2 → L1 → L0，0 环（direct evidence）。
- 相对路径跨包 import：仅 `pi-agent-handoff/extensions/parts/runtime.ts` → `../pi-subagents-support.ts`（同包内，非越层）。
- 动态 import 跨包：`pi-wechat-gateway/src/mcp.ts:196,206` 动态 import `mcp-stdio-server`（已声明依赖）；其余 `await import(...)` 均为包内相对路径或第三方包（direct evidence）。

## 3. 实测数字表

| 指标 | 实测值 | 复算来源 | 说明 |
|---|---|---|---|
| workspaces | 24 | measure-sharing.mjs | 根 `package.json:6-31` 列出 24 个子目录 |
| sourceFiles | 196 | measure-sharing.mjs | 排除 `.d.ts`/test/archive/dist |
| kitImports | 67 | measure-sharing.mjs | 65 import 语句 + 2 字符串（core-loader:42,44） |
| kitFiles | 70 | measure-sharing.mjs | 含 `pi-plugin-kit` 字符串的源文件数 |
| internalDeps | 40 | measure-sharing.mjs | 全部为 caret（40/40），精确 pin 内部依赖 0 个 |
| pkgWithInternalDeps | 20 | measure-sharing.mjs | 有内部依赖的包 20 个；无内部依赖 4 个（context-meter、pi-session-inject、pi-plugin-kit、mcp-stdio-server） |
| crossWsImports | 132 | measure-sharing.mjs | 精确包名匹配；含子路径共 140 条 |
| duplicateBasenames | 17 | measure-sharing.mjs | 重名 basename 17 个（paths.mjs×5、index.mjs×5、config.ts×4、contract.mjs×3 等） |
| 未声明内部 import | 0 | 逐文件比对 | 所有指向 workspace 的 import 均在 dependencies 中 |
| 闲置内部依赖 | 0 | 逐文件比对 | 40 个内部依赖全被源文件 import |
| L2→L2 直接 import | 0 | 逐文件比对 | 规则 2 无违反 |
| L1→L1 import | 0 | 定向 grep | 无环 |
| 内部精确 pin (`x.y.z`) | 0 | 40 条依赖解析 | 全部 `^x.y.z`，符合 D1（docs/capabilities.md:10） |
| 外部精确 pin | 2 | pi-wechat-gateway/package.json:46,50 | `@tencent-weixin/openclaw-weixin 2.4.10`、`qrcode-terminal 0.12.0`；非内部依赖，仅记录 |
| G5 结果 | 21 cap / 0 viol | `boundary-gates.mjs g5`（BASE 导出） | 唯一 legacy = `pi-auto/src/units/lease/index.ts` |
| kit 版本下限档位 | 3 档 | ^0.6.7（9 包）、^0.6.8（2 包）、^0.6.9（6 包） | 实际 kit 0.6.10，下限漂移见 P2-3 |
| session-registry 下限档位 | 2 档 | ^0.1.4（2 包：mailbox、wechat）vs ^0.1.5（2 包：peer、taskboard） | 实际 0.1.6 |
| 本地 `createHash("sha256")` | 7 处 | 逐文件 grep | 见 P1-2 |
| 本地 home 解析复写 | 3 处 | 逐文件 grep | 见 P1-1 |

## 4. 重复实现 / 越层 / 缺口清单（P0 / P1 / P2）

### P0（阻断级）：未发现
- 0 条 L2→L2 import、0 条未声明内部依赖、0 个闲置内部依赖、0 个内部精确 pin、0 个循环、G5 `violations=0`。无需 P0 整改。
- 证据：`git grep` 全量 import 提取表（第 2 节）、`node tools/boundary-gates.mjs g5`（BASE 导出）= `capabilities=21 violations=0`。

### P1（应整改，有语义漂移风险或绕过共享库）

**P1-1 kit `homeDir` 未导出，3 处本地复写「env.HOME 优先否则 os.homedir()」，其中 1 处口径漂移**
- 证据（direct）：
  - `pi-plugin-kit/src/paths.mjs:25-27` 的 `homeDir()` 是**非导出**函数（`pi-plugin-kit/index.mjs:17-45` 的 39 个导出名里无 `homeDir`），而 `docs/capabilities.md:90` 把 `homeDir` 列为 kit `src/paths.mjs` 的 L0 owner。
  - `pi-wechat-gateway/src/config.ts:28` `const home = () => os.homedir();`，`:92` 用它做 `stateDir` 回退（`path.join(home(), ".pi", "wechat")`）→ **不看 `env.HOME`**，与 kit 口径（`env.HOME` trim 优先）不一致。
  - `pi-auto/src/units/session/boot-done.ts:21,132` `(env.HOME ?? "").trim() || homedir()`——与 kit 同式但手抄。
  - `pi-hub-client/index.mjs:45` `(typeof env?.HOME === "string" && env.HOME.trim()) || os.homedir()`——同式手抄；该包仅 `package.json:46` 依赖 kit。
- 最小整改：从 `pi-plugin-kit` 导出 `homeDir`（`src/paths.mjs:25` 加 `export` + `index.mjs` 列名），把上述 3 处改为 import；`gateway config.ts:28,92` 同步改为 `homeDir(env)`（会改变 `PI_WECHAT_STATE` 未设且 `env.HOME` 与 `os.homedir()` 不同时的路径，需在 CHANGELOG 登记）。

**P1-2 7 处本地 `createHash("sha256")` 绕过 kit `sha256Hex`**
- 证据（direct）：`pi-agent-handoff/src/brief.ts:117`（slice 12）、`pi-auto/src/units/boot/index.ts:175`（slice 12）、`pi-auto/src/units/session/boot-done.ts:62`（slice 8）、`pi-file-write-guard/src/readstate.ts:54`、`pi-mailbox/src/delivery/plan.ts:180`（slice 12）、`pi-peer-agent/src/state.mjs:190`（slice 16）、`pi-session-integrity/src/paths.mjs:89`（slice 32）。kit 已有 `sha256Hex`（`pi-plugin-kit/src/helpers.mjs`，经 `index.mjs:36` 导出）；G5 `hash-canonical-json` pattern 只判函数体名为 `sha256`/`sha256Hex` 的实现（`tools/boundary-gates.mjs:652` 注释），故内联 `createHash` 未命中。
- 最小整改：给 kit 加可选长度参数（或统一调用后 `.slice(0,n)`），7 处改调用 `sha256Hex`；同时把 G5 `hash-canonical-json` 的 pattern 扩到内联 `createHash("sha256")` 并做阴性控制（与 docs/capabilities.md:121-123 的 lane I 扩 pattern 同法）。其中 `brief.ts:117` 与 `boot-done.ts:62` 是**内容寻址/幂等键**，口径漂移会直接破坏 handoff 幂等（`brief.ts:109-113` 注释自述）。

**P1-3 `selfCheckMailbox` 直读 presence 原始文件，绕过 `pi-session-registry` 唯一读面，且未登记白名单**
- 证据（direct）：`pi-mailbox/src/contract.mjs:135-146` 自己 `readdirSync(presence)` + `JSON.parse(readFileSync(presence/<pid>.json))` + `isAlive(pid)` 校验字段；而 `scripts` 文档只登记了 `/mailbox` 命令直读白名单——`docs/capabilities.md:79`：「`pi-mailbox/index.ts` 的 `/mailbox` 命令仍直接读 presenceDir 做展示（白名单 C28 已登记）」；`contract.mjs:24` 虽 import `readPresence` 但只在 `:30` 转出，selfCheck 自身不用。
  - 另一处已登记白名单：`pi-mailbox/index.ts:246-250` 直接 `readdirSync(presenceDir())` + `JSON.parse`（C28 展示用途）。
- 最小整改：`selfCheckMailbox` 改为消费 `pi-session-registry/lib` 的 `listPresence`/底层读取（或让 registry 暴露「原样条目 + 解析错误列表」的校验面），使「磁盘布局/必填字段」判定只活在 registry 一处；若保留现状，需在 docs/capabilities.md:79 与 `tools/boundary-gates.mjs` 的 G5 `presence-scan` 处显式登记 `pi-mailbox/src/contract.mjs` 白名单及理由（目前是非白名单缺口）。

### P2（观察/优化项）

**P2-1 `pi-session-integrity` 运行时把 kit 复制进 `<agentDir>/session-integrity/runtime/node_modules/pi-plugin-kit`**
- 证据（direct）：`pi-session-integrity/src/core-loader.mjs:42-48` `createRequire(corePath).resolve("pi-plugin-kit")` 后 `copyFileSync(index.mjs/package.json)` + `fs.cpSync(src)`；这是为穿透 pi reload 的 jiti 模块缓存（`:1-14` 注释），但制造了「安装态第二份 kit 副本」的依赖边界，且依赖 `package.json:66` 的 `^0.6.9` 与运行目录无锁。
- 最小整改（建议不紧急）：kit 版本写入副本（如 `runtime/.kit-version`），`ensureKitRuntime` 发现版本号变化即整目录替换，避免升级半新半旧；或改为把 kit 作为 peer 的绝对路径 import 而非复制整树（需先验证 jiti 缓存行为）。

**P2-2 `pi-hub-status` 自读 `listen.json` + 自建 `fetch`，未复用 `pi-hub-client` 传输面**
- 证据（direct）：`pi-hub-status/extensions/pi-hub-status.ts:20-24` 本地 `readListenFile()` 直接 `JSON.parse(fs.readFileSync(path.join(dir,"listen.json")))`；`:35-45` 本地 `probe()` 用 `fetch(...AbortSignal.timeout(3000))`。`pi-hub-client/index.mjs:222-271` 已有 `hubFetchJson`/`hubErrorOf`/`HUB_PATHS`。docs/capabilities.md:77 与 `tools/boundary-gates.mjs:575-577` 明确 `resolveHubTarget` 口径不同、有意不合并（只读展示），因此这里只是对「传输面复用」的弱项，不算第二份实现。
- 最小整改：`probe()` 改走 `hubFetchJson`（保留 3s 超时与错误文案）；`readListenFile` 是否迁移可留待 status 口径统一时再定。

**P2-3 内部依赖下限漂移（caret 口径允许，但下限跨度大）**
- 证据（direct，逐包 `package.json`）：kit 下限 3 档——`^0.6.7`（pi-mailbox:62、pi-session-registry:62、pi-hub-client:46、pi-source-gate:46、pi-wechat-gateway:48、web-search:28、pi-reload-queue:55、pi-plugins-ecosystem:63）、`^0.6.8`（pi-file-write-guard:62、pi-project-rules:61）、`^0.6.9`（其余 6 包），实际 kit 0.6.10；`pi-session-registry` 下限 `^0.1.4`（mailbox:64、wechat:49）vs `^0.1.5`（peer:68、taskboard:66），实际 0.1.6；`pi-hub-client` 全部 `^0.1.4`，实际 0.1.6；`pi-session-inject` 全部 `^0.1.0`，实际 0.1.1；`mcp-stdio-server` 全部 `^0.2.3`，实际 0.2.4；`pi-source-gate` 全部 `^0.1.4`，实际 0.1.5；`pi-auto-core` `^0.1.0` = 实际 0.1.0。
- 影响：独立发布装包时 npm 会解析到最新兼容版，本地 workspace 永远 link 到当前版本，下限只影响「仓库外消费方能否拿到新 API」；目前没有消费方用到高于下限的 API（如 `hubFetchJson` 在 hub-client 0.1.x 内），故仅建议在下次抬下限批次统一到当前 minor。
- 最小整改：加一条 `scripts/check-catalog.mjs` 风格的门：内部依赖下限禁止落后当前版本超过 1 个 minor（或统一 `^` 抬到当前版本），并在 CI 报 drift 清单。

**P2-4 `pi-auto` lease 是 G5 唯一 legacy（有意保留），与 L1 存在「同能力两套口径」的文档债**
- 证据（direct）：`pi-auto/src/units/lease/index.ts:63-79` `resolveLeaseEndpoint`（严格门槛：`PI_HUB=1` + `PI_HUB_URL` + `PI_HUB_TOKEN` + http(s)，不读 listen.json）；`tools/boundary-gates.mjs:583-587` `legacy: ["pi-auto/src/units/lease/index.ts"]`；docs/capabilities.md:77 明确「有意不并入」。
- 建议：保持现状，但把「不并入」写进 `pi-hub-client/README.md` 的迁移提示，避免后续批次误迁；同时在 `pi-auto/test` 锁定其严格门槛（当前只有源码注释）。

**P2-5 非原子直写点（散落 `writeFileSync`，不属 G5 legacy 但可收口）**
- 证据（direct）：`pi-agent-handoff/src/brief.ts:128`（brief 归档直写）、`pi-auto/src/units/session/boot-done.ts:226`、`pi-taskboard/src/pump.mjs:395,398`（brief/kickoff 直写 0600）；均属 best-effort 文本落盘，kit 已有 `writeFileAtomic`（`pi-plugin-kit/src/atomic.mjs`，`index.mjs:18` 导出）。
- 最小整改：`brief.ts`/`pump.mjs` 改用 `writeFileAtomic`（保留 0600），或明确注释「best-effort 直写可接受」并纳入 G5 `atomic-rename` 白名单说明；`pi-auto-bg/timer store.ts`、`pi-wechat-gateway/src/state-file.ts:5` 已是原子写/有理由，不动。

**P2-6 测试与契约依赖边界**
- 证据（direct）：`git grep` 命中跨 workspace import 的 test 仅 5 处——`pi-auto-timer/test/timer.test.mjs:7`（pi-auto-core）、`pi-auto/test/next-marker.test.mjs:10` 与 `pi-auto/test/pi-auto.test.mjs:49`（pi-auto-core、pi-plugin-kit）、`pi-mailbox/test/addressing-label.test.mjs:22` 与 `recipient-instance.test.mjs:23`（pi-session-registry/lib）；**全部落在各包已声明的 dependencies 内**（auto-timer:53、auto:58-60、mailbox:64）。`tests/contracts/contract-check.mjs:18-22` 只 import `node:` 内置模块，不 import 任何 workspace 包；`tools/boundary-gates.mjs:440` 把 `contract-check.mjs` 放进 `G5_EXCLUDE_FILES`。
- 风险：G5 扫描范围跳过 `test/`（`docs/capabilities.md:112` 口径），测试里可无门禁地复制实现；当前实测未发现（仅 5 处 import 复用）。
- 建议：在 `tools/verify.sh` 增加一条轻量 grep 门禁：`*/test/*` 里不允许出现 `createHash("sha256")`/`writeFileSync` 的 helper 复制（阴性控制白名单）。

## 5. 共享库收敛候选与门禁建议

### 5.1 收敛候选（按收益排序）

1. **kit 导出 `homeDir`**（L0，收益高）：消化 3 处复写 + 1 处语义漂移（P1-1）。涉及 `pi-plugin-kit/index.mjs`、`src/paths.mjs:25`、`pi-wechat-gateway/src/config.ts:28,92`、`pi-auto/src/units/session/boot-done.ts:132`、`pi-hub-client/index.mjs:45`；`docs/capabilities.md:90` 的文字已预设它属于 L0，落地即对齐文档。
2. **`sha256Hex` 统一入口**（L0，收益中）：消化 7 处 `createHash("sha256")`（P1-2），优先 `brief.ts:117` 与 `boot-done.ts:62` 两个幂等键。
3. **presence 读面单一化**（L1 `pi-session-registry`，收益中）：`selfCheckMailbox` 接 registry（P1-3）；把 `/mailbox` C28 与 contract.mjs 的直读决定写成 G5 白名单或迁移，消除「文档未登记的绕过」。
4. **hub 传输面复用**（L1 `pi-hub-client`，收益低）：`pi-hub-status/extensions:35-45` 的 `probe()` 接 `hubFetchJson`（P2-2）。
5. **kit 运行时副本版本化**（P2-1）：`pi-session-integrity/src/core-loader.mjs:42-48` 记录 kit 版本。
6. **直写点收敛**（P2-5）：`brief.ts:128`、`pump.mjs:395,398`、`boot-done.ts:226` 走 `writeFileAtomic`。

### 5.2 门禁建议（可落到 `tools/boundary-gates.mjs` / `tools/verify.sh`）

- **G5 `hash-canonical-json` 扩 pattern**：命中非 kit/白名单文件内的 `createHash("sha256")`（排除 `scripts/`、`tools/`、`tests/contracts/`），做阴性控制临时 root 注入必红、kit owner 必绿；与 lane I 扩 `path-json-io` 同法（docs/capabilities.md:121-123）。
- **G5 新增 `home-resolve`（或并入 `path-json-io`）**：命中非 kit 文件里的 `os.homedir()` / `homedir()` 与 `env.HOME` 组合，把 3 处复写收口并防新增。
- **新增 G6「内部依赖声明与 import 对账」**：脚本比对每个 workspace 的 `dependencies` 与源文件 import 集合（本 lane 第 2 节已手工跑通）：未声明内部 import 必红、闲置内部依赖告警（当前 0/0）；并同时检查 `pi-plugins-ecosystem/catalog.json` 的 `requires`（当前 24 包 0 差异）。
- **新增 G7「L2→L2 import 禁止」**：任何 `*/src/*`、`*/extensions/*` 文件中 import 到「非 L0/L1 的 workspace 包」即红（当前 132/140 条全合规）；与规则 2（docs/capabilities.md:57）机检对齐，补足 G5 只判实现体不判 import 关系的空白。
- **内部依赖下限检查**：在 `scripts/check-catalog.mjs` 加一段：内部依赖的 `^x.y.z` 下限与目标包当前版本差 ≥ 1 minor 时告警/失败（当前 kit 三档、registry 两档漂移，P2-3）。
- **测试区轻隔离**：`*/test/*` 只许 import 已声明依赖（G6 顺带覆盖），并禁止在 test 内写 `createHash("sha256")` 复制（P2-6）。

## 6. 矛盾与缺失证据

- 文档/实现不一致（1 处，direct）：`docs/capabilities.md:90` 把 `homeDir` 列在 kit `src/paths.mjs` 的 L0 owner 清单里，但 `pi-plugin-kit/src/paths.mjs:25` 的 `homeDir` 非导出、`pi-plugin-kit/index.mjs:17-45` 也未列名——这是 P1-1 三处复写的直接成因。
- 文档口径与度量口径差异（非矛盾，已说明）：`measure-sharing.mjs` 的 `crossWsImports=132` 不计子路径 import，完整跨 workspace import 为 140；`kitImports=67` 含 2 条字符串字面量（core-loader:42,44），实际 import 语句 65。两者均已在第 1 节复算闭环。
- 未发现矛盾：`docs/capabilities.md:77` 「`pi-auto/src/units/lease/index.ts` 为唯一 legacy」与 `tools/boundary-gates.mjs:583-587` 及 g5 实测（21/0）三方一致；`catalog.json` 的 `requires` 与各包 `dependencies` 逐包一致（0 缺/0 多）；`package-lock.json` 24 个 workspace 全是 `link` 条目，无版本锁死冲突。
- 缺失证据/限制：本次未运行完整 `tools/verify.sh` 与各包测试（只读 lane，且工作树有并发未提交改动）；未在安装态（非 link）验证 `pi-session-integrity` 的 kit 副本与 `pi-session-registry/lib` 子路径解析；`duplicateBasenames=17` 仅度量「重名」不判语义重复（其中 `paths.mjs`×5、`index.mjs`×5 多为合法入口/薄包装，语义重复以 G5 + 第 4 节为准）。

## 7. 来源

- Kept: `package.json`（BASE）— workspaces 24 真源（:6-31）。
- Kept: 24 个 `*/package.json`（BASE）— dependencies 与 exports 逐行核对（第 2 节行号）。
- Kept: `docs/capabilities.md`（BASE）— D1 caret 口径 (:9-10)、L1/L2 分层 (:16-38)、规则 1-4 (:53-60)、能力表 hub/path/presence (:77,:79,:90)、G5 口径 (:112,:121-123)。
- Kept: `tools/boundary-gates.mjs`（BASE）— CAPABILITIES/legacy (:583-587)、G5 扫描与排除 (:440,:738,:743)、hash pattern 注释 (:652)。
- Kept: 源码文件（`pi-plugin-kit/src/paths.mjs`、`index.mjs`、`pi-mailbox/src/contract.mjs`、`pi-mailbox/src/presence.mjs`、`pi-session-registry/src/registry.mjs`、`pi-wechat-gateway/src/config.ts`、`pi-auto/src/units/session/boot-done.ts`、`pi-auto/src/units/lease/index.ts`、`pi-session-integrity/src/core-loader.mjs`、`pi-hub-status/extensions/pi-hub-status.ts`、`pi-hub-client/index.mjs`、`pi-taskboard/src/pump.mjs` 等）— 每条结论附 `file:line`。
- Kept: `.pi/plans/intrusion-sharing-split-audit-20261219/legs/measure-sharing.mjs`（BASE）— 实测数字来源与口径。
- Kept: `pi-plugins-ecosystem/catalog.json` + `scripts/check-catalog.mjs`（BASE）— requires 与实际依赖对账。
- Rejected: 工作树未提交文件 — 任务要求按 BASE 快照取证，避免并发改动污染。
- Rejected: `archive/` 下历史 contract-check/wf.js — 非当前实现面，仅用于 basename 重名统计口径解释。

## 8. 下一步（仅真正值得跟进的）

1. 先落地 P1-1（kit 导出 `homeDir` + 3 处改 import），它同时修掉 docs/capabilities.md:90 的文档/实现不一致与 gateway 的 env.HOME 语义漂移。
2. 落地 P1-2 的 `sha256Hex` 统一 + G5 pattern 扩展，优先覆盖两个幂等键（`brief.ts:117`、`boot-done.ts:62`）。
3. 决定 P1-3 的处置口径（迁 registry 或登记白名单），否则 G5 的 presence-scan 存在未登记的旁路。
4. 把 5.2 的 G6（依赖声明对账）与 G7（L2→L2 禁止）做成机检，才能保证后续批次不回归；P2-3 的版本下限漂移可并入同一脚本。

```acceptance-report
{
  "criteriaSatisfied": [
    {
      "id": "criterion-1",
      "status": "satisfied",
      "evidence": "报告写入指定输出路径，含 0 摘要/1 方法/2 依赖总表/3 数字表/4 P0-P2 清单/5 收敛与门禁/6 矛盾/7 来源/8 下一步，覆盖 24 个 workspace（含任务点名的 16+ 个包），含 196/67/70/40/20/132/17 全部实测值与 GB5 结果 21/0"
    }
  ],
  "changedFiles": [],
  "testsAddedOrUpdated": [],
  "commandsRun": [
    {
      "command": "node .pi/plans/intrusion-sharing-split-audit-20261219/legs/measure-sharing.mjs",
      "result": "passed",
      "summary": "workspaces=24, sourceFiles=196, kitImports=67, kitFiles=70, internalDeps=40, pkgWithInternalDeps=20, crossWsImports=132, duplicateBasenames=17"
    },
    {
      "command": "git archive 68977aa | tar -x -C /tmp/base && cd /tmp/base && node tools/boundary-gates.mjs g5",
      "result": "passed",
      "summary": "G5 capabilities=21 violations=0 root=/tmp/base"
    }
  ],
  "validationOutput": [
    "measure-sharing.mjs JSON: 24/196/67/70/40/20/132/17",
    "full cross-workspace import statements=140 (132 exact + 8 subpath), 0 L2->L2, 0 undeclared internal imports, 0 unused internal deps, 0 internal exact pins"
  ],
  "residualRisks": [
    "未运行完整 tools/verify.sh 或各包测试（只读审计限制）",
    "未在非 link 的安装态验证 pi-session-integrity 的 kit 副本与子路径 exports 解析",
    "duplicateBasenames=17 仅统计重名，未逐对判定语义重复"
  ],
  "noStagedFiles": true,
  "diffSummary": "只读审计；除指定输出路径（及允许的 evidence/b-sharing-audit.md 副本）外未改动仓库文件",
  "reviewFindings": [
    "no blockers: 0 L2->L2 imports, 0 undeclared/unused internal deps, G5 21 capabilities 0 violations",
    "P1: kit homeDir 未导出致 3 处复写（pi-wechat-gateway/src/config.ts:28 有 env.HOME 语义漂移）",
    "P1: 7 处本地 createHash(\"sha256\") 绕过 kit sha256Hex（brief.ts:117、boot-done.ts:62 影响幂等键）",
    "P1: pi-mailbox/src/contract.mjs:135-146 selfCheckMailbox 直读 presence 未登记白名单"
  ],
  "manualNotes": "报告同时复制到任务允许的唯一仓内文件 .pi/plans/intrusion-sharing-split-audit-20261219/evidence/b-sharing-audit.md；所有证据均用 git show BASE 取证，未基于工作树改动。"
}
```
