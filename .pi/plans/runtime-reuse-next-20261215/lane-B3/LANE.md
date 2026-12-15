# lane B3 — ambientExtensions=on 副作用验证 + `session_start` 5 s 拆解（已完成）

只写 `lane-B3/**`；`work/pi-subagents` 与 `~/.pi/agent/**` 只读（本探针把可写状态全部改道 `lane-B3/tmp`，
结束时清理）。探针：`lane-B3/probe-sideeffects.mjs`，验收门：`lane-B3/gate-b3.sh`。

## 复跑命令

```bash
cd /home/xuqianhui/pi-plugins
node .pi/plans/runtime-reuse-next-20261215/lane-B3/probe-sideeffects.mjs
bash .pi/plans/runtime-reuse-next-20261215/lane-B3/gate-b3.sh
```

探针口径（与 `work/pi-subagents/src/runs/shared/child-session.ts:575-588` 同形）：同进程先起父会话
（12 个 ambient 扩展，`mode=rpc` + stub UI，mailbox 才登记），再起子会话（独立 `DefaultResourceLoader`
+ `AgentSession`）；对照 `off`（`noExtensions:true`，同 cwd）与 `on`（12 扩展，同 cwd），再做跨 cwd
首个 `on` 子会话的逐扩展 `session_start` 打点。子会话 `sessionManager` 先落一条 user 消息让会话文件
存在（否则 guard selfCheck 因 no-file 跳过 claim）。探针启动时清掉继承的 `PI_SUBAGENT_*` /
`PI_ASYNC_NATIVE_RUNNER` 等子进程 marker（否则 pi-auto/agent-handoff/peer/subagents 工厂直接 return）。

## 1. 副作用 off/on 对照（同 cwd，父会话已在跑；数据来自最后一次探针输出）

| 指标（子会话增量） | off（`noExtensions:true`） | on（12 扩展，同 cwd） | 来源 / 含义 |
|---|---|---|---|
| 装载扩展数 | 0 | 12 | loader `extensions.length` |
| loader 耗时 | 4.6 ms | 6.1 ms | `DefaultResourceLoader.reload()` |
| createAgentSession + bindExtensions | 0.6 ms | 48.0 ms | 探针计时 |
| mailbox presence 文件数 Δ | 0（文件数仍 1） | **0（文件数仍 1）**，但内容被覆盖 | `pi-mailbox/index.ts:365` `presence/${process.pid}.json`；父 `sessionId` 被替换成子 `sessionId`（串号） |
| mailbox inbox 目录 Δ | 0 | 0 | `inbox/${process.pid}/` 也是同 pid 共用一个 |
| pi-auto session 状态文件数 Δ | 0 | **0（文件数仍 1）**，内容被覆盖 | `pi-auto/src/kit/paths.ts` `session-${pid}.json`；子会话写走了父的 `sessionId`/`cwd` |
| pi-auto audit.log 行数 Δ | 0 | **+3**（`session-start`/`skip`/`boot-brief skip`） | `audit()` 只追加、没互相覆盖；但子会话 `session-start` 记成 `resumed:true`（读到了父的同 pid 状态） |
| session-integrity claim 文件 Δ | 0 | **+1**（父/子各 1，共 2） | 同 pid、不同 instance 文件名 `…-<pid>-<instance>.json`，互不覆盖 |
| session-integrity owner 文件 Δ | 0 | **+1**（不同会话文件各 1 指针） | `owners/<sessionKey>.owner.json`，token 独立 |

同 pid 两实例**同一份 session 文件**（直接验证 0.8.0 claim 无覆盖）：

- `sameSessionFile:true`，父/子 `sessionId` 相同；
- claims：`3003342647f2513e16ed84e31cbcb3c6-2447277-p2447277-3425b479.json` 与
  `3003342647f2513e16ed84e31cbcb3c6-2447277-p2447277-4b792cc1.json` **两条并存**（同 key+同 pid，
  靠 `-instance` 区分，后者没有覆盖前者）；
- owners：仍只有一份 `…owner.json`，保留父实例的 `token`/`instance`，子实例按 follower 处理、不覆盖指针。

**结论（副作用）**：
1. **`pi-session-integrity` 0.8.0 的 claim/owner 新口径成立**：同 pid 两实例各自一条 claim，无覆盖；
   同会话文件的 owner 指针保持单写者。
2. **`pi-mailbox` 存在同 pid 名册串号**：`presence/<pid>.json` 与 `inbox/<pid>/` 只按 pid 命名，父子
   两实例互相覆盖；文件数不增，父会话的 `sessionId` 被替换成子的（两边 timer 还会继续互相刷）。
3. **`pi-auto` 存在同 pid 状态覆盖 + 审计语义失真**：`session-<pid>.json` 被后启动的子会话覆盖；
   `audit.log` 追加不丢行，但子会话被标成 `resumed:true`（把父的状态当成自己之前的会话）。

## 2. 跨 cwd 首个 `on` 子会话 `session_start` 逐扩展拆解

> 历史读数 5042 ms 在当前机器上**正常路径未复现**；正常跨 cwd 首次为 loader 151 ms + bind 90.1 ms。
> 用受控故障注入（PATH 放一个挂起的假 `secret-tool`）后 `bindExtensions = 5067.7 ms`，其中
> **`web-search` 5018.3 ms**，与历史 5042 ms 吻合 ⇒ 历史 5 s 的最大头是 `web-search` 的 keyring 5 s 超时，
> 不是模块编译/import，也不是 pi-auto/mailbox 的启动扫描。

正常跨 cwd（新 cwd，12 扩展，`loader=151 ms, create=0.9 ms, bind=90.1 ms, session_start 合计=90 ms`）：

| 排名 | 扩展 | `session_start` 耗时 | 备注 |
|---|---|---|---|
| 1 | **web-search** | **41.9 ms** | `index.ts:223` `session_start` 里 `await resolveRuntime()` → `keyringLookup`（同 cwd 命中模块缓存时仅 0.2 ms） |
| 2 | pi-session-integrity | 19.3 ms | 读/写 owner 指针 + selfCheck |
| 3 | pi-subagents | 15.6 ms | 11 个 `session_start` handler（含异步 beginAgentDiscovery，不阻塞） |
| 4 | pi-mailbox | 11.9 ms | 契约自检 + 写名册 |
| 5 | pi-auto | 0.8 ms | 本次临时 state 根很小；大 state/锁时可能更慢 |
| 6 | pi-agent-handoff | 0.3 ms | 去抖初值 + 换手回读 |
| 7 | pi-peer-agent | 0.1 ms | watcher 启动 |
| 8 | pi-file-write-guard | 0.0 ms | |
| 9 | context-meter / pi-undo / sudo / pi-reload-queue | 各 0.0 ms | 无 heavy `session_start` |

受控故障注入（新 cwd 让 web-search 重新拿到一份模块实例、miss 缓存清空；假 `secret-tool` 挂起）：

| 排名 | 扩展 | `session_start` 耗时 | 说明 |
|---|---|---|---|
| 1 | **web-search** | **5018.3 ms** | 12 个 keyring lookup 并发，统一撞 `KEYRING_TIMEOUT_MS=5000` |
| 2 | pi-session-integrity | 23.2 ms | |
| 3 | pi-subagents | 15.9 ms | |
| 4 | pi-mailbox | 9.4 ms | |
| — | 其余 8 个 | ≤0.4 ms | |

合计：`loader=145.5 ms, create=0.6 ms, bind=5067.7 ms, session_start_sum=5067.6 ms`；即 5018.3 ms
（99%）来自 `web-search`，与旧读数 `bindExtensions 5042 ms` 只差 ~24 ms（其余扩展之和）。

根因/可解性（带来源）：
- `web-search/config.ts:123` `KEYRING_TIMEOUT_MS = 5_000`（可用 `PI_WEBSEARCH_KEYRING_TIMEOUT_MS` 覆盖）；
  `web-search/index.ts:223-228` `pi.on("session_start", async …)` `await Promise.all(providers.map(resolveRuntime))`，
  每 provider 做 key/zone 两次 `secret-tool lookup`（经 `pi.exec`，默认 5 s 超时）。keyring 锁住/无响应时，
  本次 `session_start` 被 `pi.exec` 的超时钉到 ~5 s。
- 跨 cwd 的影响是**模块实例缓存**：同 cwd 子会话复用父的 web-search 模块（miss 缓存还在，0.2 ms），
  跨 cwd 重新装载后 keyring miss 缓存为空（41.9 ms；挂起时 5018.3 ms）。
- **能否用 `await import` / 延迟钩子解决**：`await import` 不解决（loader 仅 145–151 ms，5 s 不在 import）；
  正解是把 web-search 的 keyring 解析移出 `session_start`（放到第一次搜索/后台预热）或给该 hook 加短超时/跳过
  （`WEBSEARCH_KEYRING=off` 或在 `session_start` 只做非阻塞 warmup）。pi-auto 的启动期大 state 扫描不在本次
  5 s 里（临时 state 0.8 ms），但真实大 state 下应另行打点。

## 3. 默认是否继续 `off`

**建议：继续保持默认 `off`（显式 opt-in `PI_SUBAGENTS_FOREGROUND_AMBIENT_EXTENSIONS=1` 已够）。**
理由（按证据权重）：
1. 副作用语义仍不安全：同 pid 的 `pi-mailbox` presence 名册与 `pi-auto` session 状态文件都会被进程内子会话
   覆盖（串号/`resumed` 失真）；同工作区不是零副作用。`pi-session-integrity` 0.8.0 已安全，但另外两个包
   没有 `(pid, instance)` 维度。
2. 成本：同 cwd 仍需 +12 扩展装载（本测 loader 6.1 ms + bind 48 ms），跨 cwd 首个若 keyring 挂起可放大到
   ~5 s（web-search 超时）；且跨 cwd 的内存 +9.6 MB（旧 lane-B 读数）仍在。
3. 若将来要自动 on：先给 mailbox/pi-auto 加 instance/sessionId 维度（或子会话禁用这两个的 shared 状态），
   并把 web-search keyring 移出 `session_start`；之后可再评估「同 cwd 缓存命中时自动 on」。

## 4. 未验证 / 备注

- 未在真实 TUI/RPC UI（含真 keyring、真 `secret-tool` 锁住场景）里观察；5 s 归因用假 `secret-tool` 注入
  复现了 5018 ms，历史那次 5042 ms 本身没有现场日志确认是同一个超时。
- 只核了 mailbox / pi-auto / session-integrity 三类落盘；其余 9 个扩展只看了 `session_start` 耗时与错误
  （本次 0 error），未逐个审计其后台副作用（pi-peer-agent watcher、pi-subagents supervisor/watchdog、
  pi-undo、pi-agent-handoff audit 等）。
- 同 pid 的 owner 晋升（`agent_start` 转 owner）、15 s 心跳下的 follower/接管竞争未长时间跑；本探针只到
  `session_start`/viewer 阶段。
- `gate-b3.sh` 小修：`git status --porcelain` 默认折叠未跟踪目录，且原白名单漏了同批 `PLAN.md`/`lane-B2/`/
  `lane-C2/`；改为 `--porcelain -uall` 并补全 PLAN 列出的四 lane 落点后，改动域检查才可判定（本 lane 只改
  `lane-B3/**`）。
- 探针显式 `process.exit(0)`（扩展 timer 会挂住事件循环），并在退出前清理 `lane-B3/tmp`。
