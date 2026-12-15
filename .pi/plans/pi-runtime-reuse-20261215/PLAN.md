# PLAN — pi 运行时复用：三条工作面拆分（2026-12-14）

上游调研与读数见同目录 `REPORT.md`；hub 契约审计见 `R2-hub-contract.md`；探针 `probes/`。
本文件只定义**工作面边界 / 交付物 / 验收门 / 依赖**，是派单前置（规则 26）。

## 拆法（按「代码归谁」切，不按阶段切）

| lane | 归属 | 仓 / 目录（绝对路径） | 文件域（互斥） |
|---|---|---|---|
| **A** | pi 上游（earendil-works/pi） | `/home/xuqianhui/work/pi-upstream`（monorepo，包 `packages/coding-agent`） | 该仓 `packages/coding-agent/src/core/extensions/**` + `packages/coding-agent/test/**`；**禁**碰本机 `~/.pi/agent/install/**` 的已安装 dist |
| **B** | 外部插件（不是我们的仓） | `/home/xuqianhui/work/pi-subagents`（fork 可推：`fork` remote）+ `~/.pi/agent/npm/node_modules/@pi-archimedes/sudo`（只读） | `work/pi-subagents/**`；sudo 只读，改动只能以 issue 草稿/补丁文件形式交付 |
| **C** | 自研插件（我们的） | `/home/xuqianhui/pi-plugins/pi-session-integrity` + `/home/xuqianhui/pi-hub-suite/pi-hub`（只写提案，不改生产代码） | `pi-session-integrity/**`；`pi-hub/**` **只读**（本批只出提案 + diff，不动线上服务） |

依赖：A、B、C 互不依赖，可并行。C 的实例令牌是「同 pid 多实例托管」的前置；A 是「跨工作区合并成一个宿主」的前置。

## lane A — pi 上游：扩展模块缓存按 (cwd, path) 键控

- **为什么**：`dist/core/extensions/loader.js:91-106` 的 `useExtensionCacheCwd()` 是**全局单槽**：换 cwd 就
  `clearExtensionCache()`，且每次重编译走 `moduleCache:false`（`:503-537`）。实测 4 个工作区同宿主 219 MB
  （每个 +27~40 MB），反复 `reload` 6 次 147→235 MB 并出现 `MaxListenersExceededWarning`。
- **改什么**：缓存键从「单 cwd」改成「(cwd, resolvedPath)」的 Map（容量有界，比如按 cwd LRU 2–4 条），
  `clearExtensionCache()` 语义保留（显式清全部）；`isCurrentCacheToken` 改成按 (cwd, generation) 命中。
- **交付物**：①源码修改（TypeScript，`packages/coding-agent/src/core/extensions/loader.ts`）；
  ②同 / 异 cwd 交替 `reload()` 的单元测试（断言：模块求值次数不随 reload 增长、工厂每会话一份、无监听器累积）；
  ③`gate-a.sh`（三态退出码）；④`LANE.md`（边界/复跑/未验证）；⑤PR 草稿（标题/正文/patch，遵循 `CONTRIBUTING.md`）
  与**是否可推 fork** 的结论（推不推由父会话裁）。
- **验收**：a) 受影响包测试全绿（贴命令与数字）；b) 我们的探针口径下「4 个不同 cwd」PSS ≤ 150 MB 或
  `moduleLoads` 不随 reload 增长（二者给实测）；c) 公共 API / 事件语义不变（`grep` 证明只改缓存层）；
  d) 阴性对照：在未打补丁的版本上同一测试必须红。
- **不许**：改 `~/.pi/agent/install/**` 已安装产物；改 rpc/print 行为；把缓存改成无界。

## lane B — 外部插件：子会话写保护缺口 + 扩展体积（剔除实验：真大头是 pi-subagents）

- **B1（pi-subagents，fork 可推）**：进程内子会话默认 `noExtensions: !launch.ambientExtensions`
  （`src/runs/shared/child-session.ts:576`）⇒ `pi-session-integrity` 不装载 ⇒ 子会话 claim=0/owner=0（上一轮实测）。
  做：量化「开 ambient extensions」的代价（每 child 一个 loader 的边际内存、启动耗时），给一个**默认关、opt-in 开**的
  开关设计 + 实现 + 测试（不改变默认行为）。
- **B2（只读量体，目标已订正）**：顺序累计口径已推翻（`probes/ablate.mjs` 剔除实验）——`sudo` 仅 ≈1.4 MB，
  **`pi-subagents` ≈21.5 MB** 才是大头（占扩展总量 41%）。产出：懒加载可行性（哪几条 import 可后置）+ issue/PR 草稿。
  **不许**改 `~/.pi/agent/npm/**` 里的包。
- **交付物**：`LANE.md`（读数为准）+ 分支/commit（B1）+ `gate-b.sh` + issue 草稿（B2）。**不碰 pi-plugins / pi-hub**。
- **验收**：B1 的改动有测试且默认行为不变（贴「默认 vs opt-in」两组读数）；B2 的 17.4 MB 能拆到具体 import 链
  （每条给 file:line），且给出「不做上游改动也能省」的最小方案是否存在的明确结论。

## lane C — 自研插件：`(pid, instance)` 身份 + hub 阶段 0 提案

- **C1（`pi-session-integrity`，可改）**：按 `REPORT.md` §6.2 实现实例令牌：claim 文件名 `…-<pid>-<instance>.json`、
  claim/指针加 `instance` 字段、`ownerAlive` / `ensureViewerPointer` / `detectConflicts` / `claimIsWriter` /
  `proc.openWriters` 的 self 识别改 `(pid, instance)`、`guard.mjs` 取实例值（env `PI_SESSION_INSTANCE`，缺省随机）。
  **`CORE_API_VERSION` 保持 3**；旧指针（无 `instance`）按 pid 语义兼容并在 README「边界（诚实说明）」写清降级。
- **C2（`pi-hub` 只读）**：阶段 0 的精确改动提案（`IDLE_MS` 10 min → 2–3 min，客户端 `POST /lease` 节奏核对）
  + 回滚步骤；**不写 `pi-hub` 仓**，只出 diff 文本与验收脚本。
- **交付物**：`LANE.md` + `gate-c.sh` + 源码/测试改动（C1）+ `hub-stage0.patch.txt`（C2）。
- **验收**：a) `pi-session-integrity` 既有测试全绿；b) 新增阴性对照测试：同 pid 两实例对**同一份**文件必须
  `detectConflicts risk=true` 且第二个 `tryClaimOwner` 得 `owned-by-live-process` —— **在未改的代码上该测试必须红**；
  c) 不同文件两实例仍各自 owner（已验过的正向用例要固化）；d) `pi-mailbox/bin/contract-check.mjs` C4 与
  `test/reload-cache.test.mjs` 仍绿；e) `CORE_API_VERSION` 仍是 3（贴 grep）。

## 复核（规则 7）

C1 的产出由**产出方之外**的 `reviewer` 用同一 `gate-c.sh` 独立重跑，并**自己制造**一条同 pid 同文件的双写场景；
父会话只核 4 个锚点：测试计数、`CORE_API_VERSION` 字面量、阴性对照在新旧代码上的红/绿、改动文件清单。
A 的产物由父会话核：patch 只落在缓存层 + 两组读数；B 由父会话核：默认行为 diff 为空 + 两组读数。

## 资源槽

三条 lane 都只跑单元测试 / node 探针，**不申请 CPU/内存槽**（规则 31：无 `slots run` 调用）；禁止起安卓设备动作。

## 不做（本批边界）

- 不实施 hub 分片宿主（6–8 人日，等 A/C 落地后另立 lane）。
- 不实施「hub 全进程内」（16 人日 + 崩溃隔离重设计）。
- 不改生产线上服务（`systemctl --user restart pi-hub` 一类动作留给用户/后续批准）。
