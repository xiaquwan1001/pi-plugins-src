# 调研：pi 实例间复用 node 运行时（2026-12-14）

范围：**能不能让多个 pi 会话共用一个 node 运行时**（省内存），顺带回答「subagent 形态是否更省」。
产出：本报告 + `R2-hub-contract.md`（hub 侧契约审计，子代理 R2）+ `probes/`（12 个可复跑探针脚本）。
本轮只做调研与实测，**没有改任何生产代码**。

---

## 0. 结论（先看这 6 条）

1. **复用成立，收益在「运行时 + 扩展」这一层，而且只交一次钱**：node + pi SDK + 12 个扩展 ≈ **140 MB PSS**；
   之后**同工作区**再加一个会话，空会话边际 **0.1–0.2 MB**（4 会话合计 142 MB，实测），真会话边际 ≈ **2.5× 会话文件大小**（上下文，不可共享）。
2. **对照独立进程**：4 个同工作区会话，一个宿主 **142 MB** vs 4 个 `pi` 进程 ≈ **560 MB**（按 140 MB/进程）。
   端到端也验过：同进程两个会话并发跑一回合、各自写自己的 `.jsonl`，**194.8 MB / 2 会话**（独立进程 ≈ 360 MB）。
3. **「一个宿主托管所有工作区」现在不成立**，卡点不在内存也不在 SDK，而在 pi 的**扩展缓存按 cwd 全局单槽**：
   换 cwd 就 `clearExtensionCache()` + `moduleCache:false` 重新编译 ⇒ 每多一个**不同**工作区 **+27–40 MB**
   （实测 4 个 cwd = 219 MB），并且每次 `reload()` 都重编译（实测 2 cwd 反复 reload 6 次：147→235 MB，
   还冒出 `MaxListenersExceededWarning`）。`dist/core/extensions/loader.js:91-106`、`:503-537`。
4. **正确形态是按工作区分片（shard）**：一个工作区一个 node 宿主 + N 个会话。同 cwd 不触发缓存抖动，
   收益 3–4 倍，崩溃域 = 一个工作区（比「一个全局宿主」的爆炸半径小，比「一会话一进程」大）。
5. **两条跨仓硬约束**（都不是内存问题，且都必须先解决）：
   - **扩展示例必须每会话一份**（每会话一个 `ResourceLoader`，≈3 MB）：复用同一个 loader 时，扩展工厂**只实例化一次**、
     两个会话共用同一个实例（实测 `factoryStarts=2`），`pi-session-integrity` 的守卫状态（sessionFile/ownerToken/定时器）
     会被第二个会话直接覆盖。
   - **写者身份必须从 `pid` 升到 `pid + 实例令牌`**：实测同一 pid 的两个写者对**同一份**会话文件 ⇒ claim 文件
     同路径互相覆盖（`...-<pid>.json`）、`detectConflicts` 返回 `risk=false`（阴性对照已跑，见 §3.4）。
     这是 `~/tools/agent-mem-probe.md` 附录里那条「未实现（已排序）」的具体缺口。
6. **不建议**把 hub 直接改成全进程内（一会话一 `AgentSession`）：R2 审计 **≈16 人日**，且崩溃隔离（H1）
   与 owner 指针 pid 身份（H2）是两道必须重设计、不能靠代码补丁绕过的门。中间档（分片宿主）能拿到大部分收益。

> 用户体验层面的替代答案仍然是「降低并行度」：整机 agent 全家目前 **2665 MB PSS（8.5% MemTotal，13 进程）**，
> 而单会话中位 134 MB —— 关掉 4 个闲置会话比任何架构改造都快。见 §1。

---

## 1. 现状读数（`~/tools/agent-mem-probe`，本轮复跑）

```
harness         PSS 1058 MB   9 进程
subagent-runner PSS  496 MB   4 进程
hub             PSS  140 MB   1 进程
agent 全家      PSS 2665 MB   占 MemTotal 8.5%（宿主可用 18475 MB）
单会话 harness  PSS 中位 134 MB
```

分进程口径（`/proc/<pid>/smaps_rollup`）：一个活着的 pi 会话 `Rss≈170–280 MB`，其中
`Shared_Clean≈58–61 MB`（node 二进制 + .so 代码页，**本来就已经共享**）、`Private_Dirty≈109–219 MB`（V8 堆 + 模块图 + 上下文）。
⇒ 可复用的部分就是 `Private_Dirty` 里的「模块图 + 扩展代码」，约 **90–100 MB/进程**；上下文（几十 MB 到几百 MB）永远不可共享。

---

## 2. 实测（脚本在 `probes/`，逐条可复跑）

| 阶段 | PSS | 边际 | 命令 |
|---|---|---|---|
| 裸 node | 10.1 MB | — | `node probes/resprobe.mjs 0` |
| + import pi SDK（`dist/index.js`） | 86.5–89.4 MB | **+76–79** | `node probes/resprobe.mjs 1 1` |
| + `ModelRuntime.create()` | 87.5–90.3 MB | +1–2 | `node probes/resprobe2.mjs 2 loader` |
| + 第 1 份 ResourceLoader（12 个扩展，cwd=pi-plugins） | 140.1–140.5 MB | **+50（扩展）** | 同上 |
| + 第 1 个 AgentSession | 141.5–142.2 MB | +1–2 | 同上 |
| + 再 3 个会话（**同 cwd**，每会话一个 loader） | **142.2 MB** | **+0.1~1/会话** | `SAMECWD=1 node probes/resprobe3.mjs 4 loader` |
| + 再 3 个会话（**不同 cwd**：pi-hub-suite/host-budget/Median） | 147.5 → 181.5 → **219.4 MB** | **+27~40/工作区** | `node probes/resprobe2.mjs 4 loader` |
| 同上但禁扩展（`noExtensions`） | 95.5 → **104 MB** | +2.5/工作区 | `NOEXT=1 node probes/resprobe5.mjs 4 loader` |
| 纯 SDK 空会话 ×8（无 loader） | 172.6 MB | ~+4/会话 | `node probes/resprobe.mjs 1 8` |
| 两个会话并发跑一回合（真模型，各自 `SessionManager.create`） | **194.8 MB**（base 92） | 4.5 s | `node probes/e2e.mjs` |

**上下文成本（不可共享，只能靠压缩/切会话）**，`node probes/ctxcost.mjs <jsonl>…`：

| 会话文件 | 条数 | 载入后 PSS |
|---|---|---|
| 12.3 MB | 906 | +30.3 MB |
| 7.5 MB | 4128 | +17.7 MB |
| 0.2 MB | 43 | +0.9 MB |

⇒ 经验式：**≈2.5× jsonl 字节数**（条目小则 ~4 KB/条，条目大则 ~33 KB/条）。这条解释了 fleet 里那个 1033 MB 的会话。

**扩展逐个的体量**（`node probes/extcost.mjs`，顺序加载累计口径）**已被剔除实验推翻，看下面的 abl​ation**：

> **订正（2026-12-14 二轮）**：上面那张顺序累计表把「共享 jiti/Babel 激活成本」算给了当时先触发的那一个（sudo 17.4 MB），
> 不能相加、也不能单看。正确的口径是**剔除实验**（`probes/ablate.mjs`：一份新进程加载全 12 个扩展，然后一次去掉一个）：
>
> | 去掉谁 | 剩下 11 个的边际 | 该扩展的实际份额 |
> |---|---|---|
> | 不去（基准） | 52.2 MB | — |
> | `sudo` | 50.8 MB | **≈1.4 MB** |
> | `pi-subagents` | 30.7 MB | **≈21.5 MB（占扩展总量 41%）** |
> | `pi-auto` | 52.4 MB | ≈0（噪声内） |
> | `pi-session-integrity` | 52.8 MB | ≈0（噪声内） |
> | `web-search` | 52.9 MB | ≈0（噪声内） |
>
> 单扩展单独测（`node probes/oneext.mjs <rel>`，新进程只加载它）：sudo 23.3 / pi-subagents 50.5 / pi-auto 11.0 /
> session-guard 6.9 / web-search 7.1 MB —— 这些数字包含一次性共享成本，**不能相加**（五个相加 98.8 > 十二个一起 52.2）。
> ⇒ 「扩展瘦身」的目标应是 **`pi-subagents`（≈21.5 MB）**，不是 `sudo`（≈1.4 MB）。


---

## 3. 机制发现（4 条，都带证据）

### 3.1 扩展模块按 **cwd 全局单槽**缓存，换 cwd 就重编译
`dist/core/extensions/loader.js:99-106` `useExtensionCacheCwd()`：`extensionCacheCwd !== cwd` ⇒ `clearExtensionCache()`；
`:515-525` 每次重编译都 `createJiti(..., { moduleCache: false })`。实测（`probes/reloadthrash.mjs`）：

```
base 147.5 MB, moduleLoads=2
cwd A reload → 179.4 MB (moduleLoads 3)
cwd B reload → 220.0 MB (moduleLoads 4)
…6 次 reload 后 235.4 MB，moduleLoads=8，MaxListenersExceededWarning: subagent:async-complete 11 个监听
```

⇒ 一个宿主托管 N 个**不同**工作区时，每多一个工作区 +27–40 MB，且**每次 `/reload` 都会重编译一遍并累积监听器**（泄漏）。
这就是「一个全局宿主」不可行的真正原因，也是唯一必须动 pi 上游的一处（改法：缓存按 `(cwd, resolvedPath)` 或 LRU，token 随 loader 走）。

### 3.2 复用同一个 loader ⇒ 扩展示例被两个会话共用
实测 `probes/thrash.mjs`（同一 loader 复用）：`factoryCalls=1`、`session_start` 事件**两次都投到同一个实例**（`factoryStarts=2`）。
每会话新建 loader 时（`probes/thrash2.mjs`）：`moduleLoads` 恒 1、`factoryCalls` 递增、每个实例 `factoryStarts=1`。

⇒ 结论：**模块图共享 = 免费；会话隔离 = 每会话一个 loader（+2.6–4.9 MB）**。
`pi-session-integrity` 的守卫状态是工厂闭包（`src/guard.mjs:36-58`），所以「每会话一个 loader」本身就让它 per-session，
**不需要**把 guard 改成映射表 —— 这一条修正了此前「单槽改 per-session 映射」的假设。

### 3.3 会话文件写入天然按文件隔离（已验）
`probes/e2e.mjs` 两个会话并发跑一回合，各自 `SessionManager.create()`，落了两个不同 `.jsonl`，
`~/.pi/agent/session-integrity/` 下同时出现**两个 owner 指针（同 pid、不同 token、不同文件）**和两个 claim：

```
owners/0e69…owner.json  {"pid":2621608,"mode":"owner","sessionFile":"/tmp/probe-sessions/…795109.jsonl"}
owners/2b82…owner.json  {"pid":2621608,"mode":"owner","sessionFile":"/tmp/probe-sessions/…fb8953.jsonl"}
claims/0e69…-2621608.json, claims/2b82…-2621608.json
```

⇒ 「一份会话一个写者」这条契约**与进程数无关**，同 pid 多会话也不违反。顺带发现两个小 bug：
指针/claim 里的 `cwd` 字段是 `process.cwd()`（实测写成了 `/tmp`，不是会话 cwd）——多工作区宿主下这个字段会失真。
清理探针时我误删了 `owners/*.owner.json` 全部指针（本意只删探针那两份）：**25 s 内 8/8 全部按心跳重建**、
`updatedAt` 4–15 s、`mode` 不变 —— 这条反过来验证了 README 里「心跳也负责重建」的自愈路径。

### 3.4 缺口：同 pid 两写者对**同一份**文件，检测不到（阴性对照）
`probes/collide.mjs`：同进程对同一份 jsonl 连调两次 `writeClaim`：

```
{"samePath":true,"claimFiles":1,"tokens":["tok-b"]}      ← claim 文件名 `…-<pid>.json` 只有一个，后写覆盖前写
detectConflicts risk=false others=0 reasons=[]            ← 两个真写者，判据说「无冲突」
```

根因三处：`src/paths.mjs:92-96`（claim 名只有 pid）、`src/owner.mjs:194`（`ownerAlive` 里 `owner.pid === selfPid` 直接算活）,
`src/owner.mjs:406` / `src/claim.mjs:93,118` / `src/proc.mjs:60`（`selfPid` 过滤把同 pid 的其他实例当成自己）。

⇒ 设计（见 §6.2）：身份改成 `(pid, instance)`，claim 文件名加实例后缀，指针加 `instance` 字段，三处自识别同时改。
`CORE_API_VERSION` **不升**（新字段是增量；升版会让 hub 的 `REQUIRED_CORE_API=3` 判不可用而 fail-open 到 spawn，比现在更糟）。

### 3.5 「subagent 更省」这句话要分开说
- **前台子代理（同进程 `createAgentSession`）确实更省**：省掉一份运行时（≈90 MB）。`pi-subagents` 已经是这个形态
  （`work/pi-subagents/src/runs/shared/child-session.ts:572-592` 每 child 一个 loader + 共享 `ModelRuntime`）。
- 但**它现在不受写保护**：子代理默认 `noExtensions: !launch.ambientExtensions` ⇒ `pi-session-integrity` 根本没装载
  （这也是上一轮实测「进程内子会话 claim=0/owner=0」的真实原因，不是实例身份问题）。要保就得打开 ambient extensions 并补 §6.2。
- 「后台 runner 更省」是假的：一个 runner 一个进程（129–140 MB），`tasks:[3]` = 3 个 runner。

---

## 4. 选项对比

| # | 方案 | 省多少（本例） | 代价 | 结论 |
|---|---|---|---|---|
| **A** | 降并行度 / 收紧 hub 空闲回收（`IDLE_MS` 10 min → 2–3 min，客户端用现有 `POST /lease` 保活） | 关掉 4 个闲置会话 = **−540 MB** | 0 行代码（配置）；冷启动回到秒级 | **先做** |
| **B** | 扩展瘦身：**`pi-subagents` 懒加载**（剔除实验 ≈21.5 MB/进程，不是 sudo 的 1.4 MB） | ≈**−21 MB/进程**（15 进程 ⇒ −300 MB） | 2–3 人日；改外部插件，要上游收 | **值得，独立于架构** |
| **C** | **按工作区分片宿主**（一个 workspace 一 node 宿主，N 会话 in-process） | 5 个同工作区会话 **700 → 155 MB**；不同工作区每个 ≈ +3 MB | ≈6–8 人日（RPC 适配 + registry 后端抽象 + 崩溃兜底）；崩溃域 = 一个工作区 | **推荐主路线** |
| **D** | 一个全局宿主（hub 全进程内） | 略好于 C | R2 估 **≈16 人日**；H1 崩溃隔离 / H2 owner 身份两道门 | 暂不做 |
| E | 修 pi 上游扩展缓存（按 cwd 键） | 让 C 能跨工作区合并（每个工作区从 +30 MB 降到 +2.5 MB） | 0.5–1 人日 + 上游评审（外部，不可控） | 有余力就提 PR |
| F | `worker_threads`（每会话一线程） | 与 C 接近，但每个 isolate 仍各加载一份模块图 | 实测未做；理论上省不到 C 的程度 | 不推荐（收益不确定、复杂度高） |

---

## 5. 推荐路线（分阶段，每阶段自带验收）

**阶段 0（今天，0 代码）**：hub `IDLE_MS` 收紧到 2–3 min + 客户端 lease 节奏核对；量 `agent-mem-probe` 前后 PSS。
判据：整机 agent 全家 PSS 下降 ≥ 400 MB，且手机端「点开会话」首字延迟 ≤ 现网 +1 s。

**阶段 1（独立，2–3 人日，外部插件）**：`pi-subagents` 懒加载（剔除实验：去掉它 52.2 → 30.7 MB）；
判据：`probes/ablate.mjs` 口径下 `skip=pi-subagents` 与基准的差从 21.5 MB 降到 ≤5 MB，
阴性对照：不懒加载时读数回到 +21.5 MB；且 `subagent` 工具 / workflow / inspector 三条路径冒烟都通。

**阶段 2（主路线，6–8 人日）**：分片宿主 `pi-shard`（新包，不进 hub 核心）：
- 输入：workspace 路径、要托管的会话文件列表、一条 JSONL/HTTP 多路通道；
- 每会话：`SessionManager.open(file, undefined, cwd)` + 自己的 `DefaultResourceLoader`（+3 MB）+ 共享 `ModelRuntime`；
- 事件：`session.subscribe()` → 复用 hub 的 `normalizeEvent`（**先做 spike 验事件字段同构**，R2 未验证项 #1）；
- 生命周期：空闲 N 分钟整片回收；一个会话崩（未捕获异常）只重启该片，其余片不受影响；
- 灰度：`PI_HUB_SHARD=off` 默认关，先只接 boot / handoff kickoff 这类非交互会话。
判据：同工作区 3 会话 PSS ≤ 200 MB（现网 ≈ 420 MB）；桌面 TUI 与 shard 同会话时 owner 指针语义不变
（`pi-session-integrity` 心跳/接管/`owner_gone` 全套 e2e 跑绿）；一个会话 OOM 只影响该片（主动制造，规则 28）。

**阶段 3（跨仓前置，1–2 人日）**：`pi-session-integrity` 实例令牌（§6.2）。**阶段 2 要托管「同一份文件的多实例」时必须有它**；
只托管不同文件时不阻塞，但那时 `detectConflicts` 的 fd 扫描（同 pid 无法分辨）要在 README 写成已知边界。

**阶段 4（可选）**：pi 上游扩展缓存按 cwd 键（§3.1）；做完才能考虑把多工作区并进一个宿主 / 回到选项 D。

---

## 6. 跨仓改造清单

### 6.1 hub 侧（详见 `R2-hub-contract.md`）
真契约只有三条：①会话文件布局（不加 `--session-dir`，与桌面 TUI 共用，`src/pi-args.mjs:66-67`）；
②owner 指针的真源在 pi 侧插件、hub 只读不写（`src/session-owner.mjs:19-21`）；③hub 崩不能带走所有会话（目前**只**靠子进程兑现）。
其余（MAX_LIVE、peek、SSE、handoff、boot、subagent-runs）都是实现选择，分片宿主下可原样保。
必须新写：`src/agent-runtime.mjs`（进程内 LiveSession 孪生）、`src/rpc-adapter.mjs`（19 条命令 → `AgentSession` 方法；
pi 自己的等价实现是 `dist/modes/rpc/rpc-mode.js:315-560`，676 行）、`src/resources.mjs`（per-cwd loader 池）。
`runRpcMode` 本身**硬绑 process.stdin/stdout**（`dist/modes/rpc/rpc-mode.js:661-668`）⇒ 进程内多路复用必须自己写命令适配层，不能复用。

### 6.2 `pi-session-integrity`：`(pid, instance)` 身份（1–2 人日）
| 落点 | 现状 | 改成 |
|---|---|---|
| `src/paths.mjs:92-96` | `claims/<sha(realpath)>-<pid>.json` | `…-<pid>-<instance>.json`；无实例时保持旧名（兼容） |
| `src/claim.mjs:33-47` | claim 里无实例字段 | 加 `instance`；`writeClaim/readClaim/clearClaim` 透传 |
| `src/owner.mjs:194` `ownerAlive` | `owner.pid === selfPid → true` | 有 `instance` 时要求两者都相等；同 pid 异实例按心跳 TTL 判活 |
| `src/owner.mjs:315` `ensureViewerPointer` | 「自己的指针」= `current.pid === selfPid` | `=== selfPid && (current.instance ?? legacy) === instance` |
| `src/owner.mjs:406` `detectConflicts` / `src/claim.mjs:93,118` / `src/proc.mjs:60` | selfPid 过滤 | 同 `(pid, instance)`；fd 扫描在「同 pid 异实例」时无法分辨 ⇒ README 写边界 |
| `src/guard.mjs` | 工厂闭包状态（已 per-loader） | 只加：从 `PI_SESSION_INSTANCE` 或启动时生成的随机值取 `instance`，随 claim/指针写 |
| `CORE_API_VERSION` | 3 | **不升**（增量字段；升版会让 hub fail-open 到 spawn） |

验证（每条都要阴性对照）：①同进程两实例对**同一份**文件 ⇒ 第二个必须判 `owned-by-live-process`、`detectConflicts risk=true`
（现在的读数 `risk=false` 就是阴性对照）；②同进程两实例对**不同**文件 ⇒ 各自 owner、互不打扰（已验，见 §3.3）；
③老指针无 `instance` 字段 ⇒ 仍按 pid 语义读，但降级在 README 写明；④`pi-mailbox/bin/contract-check.mjs` C4 与
`test/reload-cache.test.mjs` 按 `CORE_API_VERSION` 字面量读，改字段后要重跑。

---

## 7. 未验证 / 坑（别当结论用）

1. **事件字段同构**：`AgentSession.subscribe()` 的事件与 rpc jsonline 的 `JsonAgentSessionEvent` 是否逐一对应 —— 决定 hub 的
   `normalizeEvent`（`src/pi-session.mjs:626-735`）能否原样复用。需 0.5–1 天 spike（同一会话分别用 `runRpcMode` 与
   `createAgentSession` 跑一遍 diff）。**未验证**（本轮 `e2e.mjs` 只证明功能通、没比字段）。
2. **交互阻塞**：进程内扩展 `ctx.ui.confirm` 的 await 是否会卡住整个宿主事件循环（现在是另一个进程天然隔离）。**未验证**，高风险。
3. **`PI_HUB_TOKEN` / `PI_HUB_BOOT` 的注入面**：进程内没有「给这个会话的 env」；只能换通道（扩展 context 自定义字段 / 信箱）。**未验证**。
4. **`cwd` 字段失真**（§3.3）在现实里影响谁：`owner.cwd` / `claim.cwd` 的消费方（hub 状态面板、`describeOthers`）可能显示错工作区。
5. 本轮探针都跑在本机 30.6 GB 机器上；`PSS` 只算物理页，**swap 未计**（fleet 里 nesting 的 hub 树有 317 MB swap）。
6. **量体口径的坑**：同进程顺序加载 12 个扩展的「累计增量」会把共享的 jiti/Babel 一次性成本记到当时那个扩展头上（sudo 17.4 MB 就是假象，真份额 1.4 MB）。
   任何「某扩展占 X MB」的数必须用**剔除实验**（`probes/ablate.mjs`）或独立进程对照（`probes/oneext.mjs`）复核。
7. R1（SDK 同进程共享/私有状态清单）的原始子代理因网关 `APIConnectionError` 失败两次；§3.1–3.2 的结论由我本人实测补上，
   **没有**做完整的「模块级单例」静态清查（`grep process.env =`/`process.chdir` 的结论来自 R2 的未验证项 #2，仍属未验证）。

---

## 附：复跑入口

```bash
cd ~/pi-plugins/.pi/plans/pi-runtime-reuse-20261215/probes
node resprobe.mjs 1 8                    # 纯 SDK，N 个空会话的边际
SAMECWD=1 node resprobe3.mjs 4 loader     # 同 cwd 4 会话（真扩展）
node resprobe2.mjs 4 loader               # 4 个不同 cwd（复现扩展缓存抖动）
NOEXT=1 NOSKILL=1 NOCTX=1 NOPROMPT=1 node resprobe5.mjs 4 loader
node extcost.mjs                          # 逐个扩展体量
node ctxcost.mjs ~/.pi/agent/sessions/--home-xuqianhui--/…jsonl
node thrash.mjs 4 alternating             # 复用 loader ⇒ 工厂实例共用
node thrash2.mjs 4 same                   # 每会话新 loader ⇒ 工厂每会话一份
node reloadthrash.mjs                     # cwd 抖动 + reload 泄漏
node e2e.mjs                              # 同进程两会话并发一回合（真模型）
node collide.mjs                          # 阴性对照：同 pid 两写者 ⇒ 检测不到
~/tools/agent-mem-probe                   # 整机舰队快照
```
