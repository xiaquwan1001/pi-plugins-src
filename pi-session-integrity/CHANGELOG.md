# CHANGELOG

## 0.12.3 — 2026-12-30（重复能力下沉：canonicalSessionPath 委托 pi-plugin-kit canonPath）

- `src/paths.mjs#canonicalSessionPath` 改为薄委托 `pi-plugin-kit#canonPath`（不再本地写 `realpathSync` 兜底 `path.resolve`）。
  保留历史**空串/非字符串**分支：`""` 仍返回 `path.resolve("")`（= cwd，而非 kit 的 `""`）；非字符串仍由 `path.resolve` 抛 TypeError。
- 导出名/契约面不变（`CORE_API_VERSION` 与 C21 导出名快照不动）；新增 `test/paths-canon.test.mjs`（3 例：realpath/不存在/空串/非字符串）。
- 依赖下限 `pi-plugin-kit >=0.6.9` → `>=0.6.22`。用例 82 → 85。

## 0.12.2 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.12.1 — 2026-12-27（只读体检改消费 pi-session-jsonl）

- `src/inspect.mjs` 的 `inspect` / `listSessionFiles` / `auditSessions` 只读路径改由零依赖 `pi-session-jsonl` 提供（`inspectSessionFile` / `listSessionFiles`）；`FRESH_TAIL_MS` 仍在调用时读取并作为 `freshMs` 注入，窗口/扫描上限口径不变。
- `src/salvage.mjs` 的纯函数 `salvageLine` 与 `src/paths.mjs` 的 `readRange` / `lastNewlineOffset` 由 `pi-session-jsonl` 唯一实现并在本包转出；`core.mjs` 导出名快照（C21）与 `CORE_API_VERSION = 3` 不变。
- 写/安全路径完全留本包且未改行为：`repairTail`、`checkpointConflict`、`listConflicts`、`cleanConflicts`、owner/claim/guard/fork/`/proc` fd 检测。
- 新增依赖 `pi-session-jsonl@^0.1.0`；用例 82 未变。

## 0.12.0 — 2026-12-24（FRESH_TAIL_MS 惰性解析 + 非法 env 校验）

- `src/paths.mjs` 的 `FRESH_TAIL_MS` 由模块加载期数值常量改为函数（调用时读 `PI_SESSION_INTEGRITY_FRESH_MS`/旧别名 `PI_SESSION_GUARD_FRESH_MS`）；空/非法/≤0 回落默认 5000，避免 NaN 导致 `repairTail` 截活尾行。
- `inspect.mjs`/`salvage.mjs` 改调用函数；`core.mjs` 导出名不变（C21 快照不变）；补 4 条坏值/正控用例；用例 78→82。
- 行为变更：`=0` 不再表示关闭新鲜度闸（回落默认），README 同步。
- 契约说明：`core.mjs` 导出的 `FRESH_TAIL_MS` 由数值常量变为函数（外部读方须改为 `FRESH_TAIL_MS()`）；为避开外部 hub `REQUIRED_CORE_API=3` 硬校验 fail-open，`CORE_API_VERSION` 保持 3 并沿用协商通知先例。

## 0.11.0 — 2026-12-23（legacy 命令并入 status/体检）

- `/session-integrity-legacy` 并入 status 与 `-check`（旧影子库目录已不存在）；扩展命令 6→5，CLI 9→8 子命令，`legacy` 子命令保留为 1.0 兼容别名；其余命令名与 `/session-guard-*` 兼容名不变。
- `core.mjs` 导出面与 CORE_API_VERSION=3 不变；用例 74→78。

## 0.10.11 — 2026-12-21（R5：拆分 createGuard 为 roles/scan 子模块 + 行为快照用例）

- `src/guard.mjs` 576→271 行，只留 env 读取/状态装配/6 个钩子接线；语义段抽为 `src/guard-roles.mjs`（claimNow/ensureRole/openAsViewer/dropClaim）与 `src/guard-scan.mjs`（scan/selfCheck/心跳定时）；导出面 `createGuard`/`fmtBytes`/`notify` 不变。
- 新增 `test/guard-snapshot.test.mjs` 锁钩子→core 调用序列/`state()`/通知文案；用例 72→74。

## 0.10.10 — 2026-12-19（sha256 走 kit + 统一静默开关 `PI_RUNTIME_QUIET`）

- `src/paths.mjs#sessionKey` 改调 `pi-plugin-kit#sha256Hex`（去 `node:crypto` 本地实现）；无行为变化。
- `src/guard.mjs` 新增统一静默开关 `PI_RUNTIME_QUIET=1/on/true/yes`：命中时不装心跳 `setInterval`（钩子/显式命令不变）；默认不变；用例 72 未变。


## 0.10.9 — 2026-12-19（core-loader 复制 kit 整张图（配合 kit barrel））

- `core-loader` 的 `ensureKitRuntime()` 递归复制 kit 的 `src/` 整张图（配合 kit 0.6.10 的 barrel 形态；否则 runtime 副本解析不到 kit 子模块）；修 reload/e2e 3 例；用例 72 未变。

## 0.10.8 — 2026-12-19（README 版本漂移修正）

- README 抬头版本对齐当前 package.json（删除陈旧的 0.6.0「未发布」叙述）；无代码/行为变化；用例 72 未变。

## 0.10.7 — 2026-12-19（guard 纯 helper 提 guard-utils）

- `src/guard.mjs` 的纯 helper 提到 `src/guard-utils.mjs`；`core.mjs` 导出集（60 个名）与 `guard.mjs`（3 个名）不变；头注释压缩；无行为变化；用例 72 未变。

## 0.10.6 — 2026-12-19（waitTimeoutMs 迁 kit）

- `waitTimeoutMs` 调 kit `parseEnvPositiveMs`（env key 与默认值保留）；kit 下限 ^0.6.9；用例 72 未变。

## 0.10.5 — 2026-12-18（内部依赖改 caret 范围）

- 内部依赖改为 caret 范围（`^x.y.z`；仅在内部 API 不兼容变更时抬下限，不再精确 pin）；无代码/行为变化；用例 72 未变。

## 0.10.4 — 2026-12-18（描述/README 刷新）

- kit pin 0.6.7（无代码/行为变化）；用例 72 未变。

## 0.10.3 — 2026-12-18（capability-converge3 收口）

- repin kit 0.6.6（无代码/行为变化）；用例 72 未变。

## 0.10.2 — 2026-12-18（repin）

- 依赖 pin 同步：`pi-plugin-kit` 0.6.1→0.6.5（无代码/行为变化）。
- 用例 72（未变）。

## 0.10.1 — 2026-12-18

- README 补「排障（失败看哪里）」章节：调试流水开关（`PI_SESSION_INTEGRITY_DEBUG` / `PI_SESSION_INTEGRITY_DEBUG_LOG`）、证据目录（`owners/` / `claims/` / `conflicts/` / `repairs/`）、只读盘点 CLI 与命令、退出码、全关开关、契约版本不符与已知限制。无代码/行为变化，用例数未变（72）。

## 0.10.0 — 2026-12-18

- **默认不限制体检扫描范围**：`DEFAULT_SCAN_CAP` 32MB → `0`（0 = 不限制，全扫）；`PI_SESSION_INTEGRITY_SCAN_MB`
  默认 `0`，设正数才截断（`src/guard.mjs` / `src/inspect.mjs` / `src/paths.mjs` 同口径）；README 环境表同步。
  `CORE_API_VERSION` 仍为 3，导出面与判定口径不变；用例 72（未变）。

## 0.9.0 — 2026-12-16（`exports["."]` 冗余 alias 退役，破坏性）

- `package.json` 的 `exports` 只剩 `./core`（原 `"."` 与 `./core` 同指 `core.mjs`）；pi 扩展加载走
  `pi.extensions: ./extensions/session-guard.ts`，不受影响。外部读方（`pi-hub`）本来就只 import `pi-session-integrity/core`。
- 裸名 `import "pi-session-integrity"` 现在报 `ERR_PACKAGE_PATH_NOT_EXPORTED`（用例含阴性控制 + 正对照 `./core`）。

## 0.8.1 — 2026-12-15

**复核遗留两项：`clearClaim` 多候选歧义 + 实例值折叠告警（`CORE_API_VERSION` 保持 3）**

- `clearClaim(file, {})`（无 token）在同 pid 下有多于一条 claim 候选（同 pid 多实例）时返回 `false`：
  **不删、不猜**。之前会删「本 pid 心跳最新那份」，可能删到别的实例；单候选保持旧行为。
  仓内 `guard.mjs` 总是带 token + instance，不受影响；多实例清理请带 token 或 instance。
- 实例值规范化折叠（原始值 ≠ `[A-Za-z0-9_.-]` strip + 最长 32 字符的结果，如 `rev1!`→`rev1`、前 32 位相同的长值）
  时给一次性 `console.warn` 告警（每进程只弹一次，`src/paths.mjs` 与 `src/guard.mjs` 同口径）；
  **不改变身份/判定结果**。
- `CORE_API_VERSION` 保持 3（视为 0.8.x 补丁：只收紧无 token 歧义分支与加告警，不改协议字段/判定口径）。
- 用例 70 → 72（`test/instance.test.mjs` +2：无 token 多候选返回 `false`/单候选旧行为；折叠告警一次且不改判定）。
  `CORE_API_VERSION` 仍为 3，导出面不变。

## 0.8.0 — 2026-12-14

**写者身份从 `pid` 升到 `(pid, 实例令牌)`：同进程多会话不再是盲区**

- `claimPath` 加实例后缀：`claims/<key>-<pid>-<instance>.json`（不传实例时仍是旧名 `…-<pid>.json`）。
  0.7.x 下同一 pid 的两个写者对**同一份**会话文件会撞同名并互相覆盖；实测（`probes/collide.mjs`）
  `detectConflicts` 返回 `risk=false` —— 这就是这次改动的阴性对照。
- claim 与主人指针都加 `instance` 字段；`ownerAlive` / `ensureViewerPointer` / `detectConflicts` /
  `claimAlive` / `pruneStaleClaims` 的自我识别改成 `(pid, instance)`：同 pid 的**另一个实例**按心跳判活，
  能被看见、能挡住接管；同实例仍是「自己」（`/resume` 同文件不降 viewer）。
- 实例值来源（`createGuard` 一次生成、整个守卫生命周期不变）：`PI_SESSION_INTEGRITY_INSTANCE`
  （旧名 `PI_SESSION_GUARD_INSTANCE`）→ `PI_SESSION_INSTANCE` → 随机 `p<pid>-<8hex>`。
  **一宿主 N 会话的宿主必须给每个会话不同的值（或干脆不设，让守卫自己生成）**：设成进程级常量
  会让同进程两个会话又退化成一个身份。
- 兼容窗（fail-open 方向）：调用方没给实例（CLI/状态命令）或落盘记录没有 `instance`（0.7.x 写的）⇒
  退回只看 `pid` 的旧语义 ⇒ 升级瞬间不会把自己的旧指针误判成别人。`readClaim`/`clearClaim` 在没给实例时
  退回「本 pid 心跳最新的那份」，状态面板不会出现「未登记」。
- **`CORE_API_VERSION` 保持 3**：`instance` 是增量字段，旧读者只校验 `pid`/`startTime`/`updatedAt`，语义不变；
  升版会让 hub 的 `REQUIRED_CORE_API=3` 判不可用而 fail-open 到 spawn，比现在更糟。
- 已知边界（写进 README）：`/proc` 写 fd 扫描按 pid 跳过自己，同 pid 异实例只能靠 claim 发现；
  本包仍不证明「一宿主多会话安全」—— 它现在只是**能**看见同 pid 的第二个写者。
- 测试：新增 `test/instance.test.mjs`（8 例；同 pid 双写者同文件的用例在 0.7.1 代码上 4/8 红）。
  套件 70/70、`npm run check`、`npm run typecheck`、`pi-mailbox` contract-check 31/31 全绿。

## 0.7.1 — 2026-12-14

**写死一条边界：进程内子会话不在写保护面上（无行为变化）**

- 实测（方法：`pi -p` 由父会话用 `createAgentSession()` 起前台子代理，跑动中每秒轮询 `claims/`，事后按
  `sha256(realpath(sessionFile))[:32]` 反查）：三个进程内 `run-0/session.jsonl` **claim=0、owner=0** ——
  这类子会话根本不触发本包的 `session_start`，因此既不记账也谈不上漏检。阳性对照（同刻的后台 runner
  子会话，各自独立进程）都有 claim；父会话本体也有 claim。
- 结论写进 README「边界（诚实说明）」：本包**不证明**「一宿主多会话安全」；如果将来让这类子会话装载本扩展，
  `pid` 粒度的三处自识别（`ownerAlive` / `ensureViewerPointer` / `detectConflicts` 自排除）与 guard 的
  单槽状态会同时失效 ⇒ 「假跟随 · 真双写」。
- 待办（已排序，未实现）：`pid → pid + 进程内实例令牌`（claim 后缀、指针 `instance`、三处判据改比 instance、
  guard 改 per-session 映射）。在这之前对「一宿主 N 会话」不提供保证。

## 0.7.0 — 2026-12-14

**版本常量统一口径（加法，旧名保留 alias）**

- 新增导出 `SESSION_INTEGRITY_API_VERSION = 3`（`core.mjs`）——跨包契约面版本统一为 `<面>_API_VERSION`。
  旧名 `CORE_API_VERSION` 保留为同值 alias（兼容窗一个 minor）：C4 门与 `test/reload-cache.test.mjs`
  按它的**字面量**读/改写 `core.mjs`，形状不能变。`test/core.test.mjs` 兜底两者相等。
- `pi-mailbox/bin/core-exports.snapshot.txt` 随新增导出名重生（C21）。
- 无行为变化（导出名只增不减）。

## 0.6.1 — 2026-12-13

- 依赖 `pi-plugin-kit` 0.6.1（纯 repin：`pidAlive` / `procStart` / `agentDir` 三处口径不变，代码无行为变化）。

## 0.6.0 — 2026-12-13

- **语义变化：打开会话 ≠ 写者**。主人指针 `owners/<key>.owner.json` 加了 `mode` 字段：
  `"viewer"`（打开会话、还没写）| `"owner"`（真写者）；其余字段（pid / starttime / token / cwd /
  心跳时间）与 TTL（45 s）/ 心跳（15 s）都不变。
- `session_start` 不再抢 owner：以 `mode:"viewer"` 建/刷**同一份指针**（外部 hub 靠它看见「有人在看」
  而**不** spawn 第二个 pi），首次真的写（`agent_start` / 显式写命令 / `/session-integrity-fork` / 修尾）
  才把同一文件升为 `mode:"owner"`（token 校验 + 原子写；升级抢不到 ⇒ follower，走现有告警/让位语义）。
  硬约束不变：同一份会话同时最多 1 个真写者。
- `session_shutdown`：指针是自己的且 `mode=viewer` ⇒ 删指针（没占写者位）；`mode=owner` ⇒ `releaseOwner`
  让位语义不变。
- `claimIsWriter()` 不把 viewer 算写者（写者只有 `session` / `follower-writing`）；`session_before_switch`
  不得把「只有 viewer 的会话」当冲突（fail-open：宁可多放行一次，也不把「看一眼」误拦成「写保护」）。
- 导出面（只增不改）：新增 `ensureViewerPointer` / `readOwnerMode`；`readOwner` 仍返回指针
  对象（带 `mode`，老指针无 `mode` 按 `owner` 读）。**`CORE_API_VERSION` 保持 3**（升 4 会让外部 hub 的
  `REQUIRED_CORE_API=3` fail-open 到 spawn，比现状更糟）——语义变化靠协商通知。
- 兼容：老读方（只校验 pid 是正整数、忽略未知字段）会把 viewer 指针当活 owner ⇒ attach 只读跟随，不 spawn。
- **首写可接管活 viewer（Q2「发送即接管」）**：`tryClaimOwner` 遇到「别的活进程的 `mode:"viewer"` 指针」
  时允许接管（同一份指针、换新 token、升 `mode:"owner"`，返回 `{ok:true, adopted:true, tookOverViewer:true}`）。
  否则新来的写者只能当 writing-follower 而继续写 ⇒ 两个进程同时追加同一份 jsonl（本包要防的双写）。
  活 `mode:"owner"` 仍然不可抢（只能 follower），`escape` 语义不变；被接管的 viewer 下一拍刷不上心跳，
  按角色重建失败后降 follower 并只提示一次。
- **心跳也负责重建指针**：`claimNow` 发现「自己以为持针（owner/viewer）但指针不存在/不是自己」时按角色
  重试一次（viewer ⇒ `ensureViewerPointer`；owner ⇒ `tryClaimOwner`，死指针可拿回），重建失败才降 follower
  且只提示一次。为 D2 兜底：指针被外部删掉后本进程不重建，hub 看到 no-pointer 会再 spawn 一个 pi。
- 用例 48 → 56（+4：活 viewer 首写接管 / 原 viewer 重新裁定 / 活 owner 阴性 / 只有 owner 才写入；
  +2：指针被删后心跳重建 viewer 与 owner / 被 takeover 后降 follower 只提示一次；另 +2 为 `owner.test.mjs`
  的 `tryClaimOwner` 接管正/负单测；所有原用例保持绿）。
- **指针变更改成 lock 互斥（收掉「2 个 syscall 窗口」）**：首次认领 / 接管活 viewer /
  `ensureViewerPointer` 对已存在指针的写路径，全部在 `owners/<key>.lock/` 目录临界区（`mkdir` 原子建）内
  完成 read → 判定 → write → 回读 —— 之前是 read → `writeJson`(tmp+rename) → 回读，**不是 CAS**，两个
  进程几乎同时首写时双方都可能返回 ok（各自 token）并各写一份 jsonl。现在同一份会话同时只有一个进程能进
  临界区，输家读到的就是活 owner ⇒ `owned-by-live-process`/follower。只用 Node 内置 `fs`（零新依赖），
  `CORE_API_VERSION` 保持 3，`claim.mjs` 的写者判据不变。
  - 等待上限 2 s：等不到返回 `{ok:false, reason:"owner-lock-busy"}` ⇒ 调用方退 follower，下一拍心跳再判
    （心跳不被锁卡住）。
  - 死锁残骸不永久阻塞：按目录 mtime + `holder.json` 的 pid/starttime 判死锁 —— 死 pid 立即强夺；
    pid 活着但锁龄 > 5 s 也强夺；强夺先 rename 到唯一墓地再删，并往 `owners/lock-steals.log` 记审计
    （`why: dead-pid|age`、锁龄、原持有者、执行者）。
  - 残留口径：锁只覆盖同一 `agentDir` 下本机进程的**指针仲裁**；`refreshOwner`/`releaseOwner` 仍是 token
    校验的 read→write/unlink，不在锁内（毫秒窗口内可能写回/删掉新指针，下一拍按角色重建、一拍内收敛，
    不会产生第二个写者）。锁原子性依赖底层 `mkdir`（本地 FS 与主流 NFS；其它共享 FS 未验）。
- 用例 59 → 62：新增 `test/takeover-concurrent.test.mjs` —— **真子进程**（`node --input-type=module -e`，
  两个进程按绝对时间戳自旋对齐）对同一 viewer 指针并发首写 **20 轮**，每轮断言恰好一家拿到
  `mode:"owner"`、输家 `refreshOwner` 失败、最终指针只有赢家一个 pid；另 +2 为锁自身行为（活持有者占锁
  ⇒ 2 s 超时退 follower 且不写指针；死 pid / 锁龄超 5 s 的残留锁强夺并各记一条审计）。

## 0.5.7 — 2026-12-12

- 纯重发（判据与状态机无变化）：依赖 `pi-plugin-kit` 0.5.0 → 0.6.0；`src/proc.mjs` 的判活改走 kit
  `pidAlive`/`procStart`（输出与退化口径逐条不变），README 的版本号与平台前提表 / env 表随之进包。

## 0.5.6 — 2026-12-11

- `src/core-loader.mjs` 的 agent 目录判据改走 `pi-plugin-kit` 的 `agentDir()`（原来手抄 env 且**不 trim**）：
  `PI_CODING_AGENT_DIR` 带空白时，扩展与它写的内容寻址副本曾算到两个目录。`~` 仍原样（与 pi 自身一致）；
  用例 43 → 44（+1 静态：loader 不得再读该 env）。

## 0.5.5 — 2026-12-11

- 依赖 repin：`pi-plugin-kit` 0.4.0 → 0.5.0（代码无变化；避免 npm 树里两份 kit 并存）。

## 0.5.4 — 2026-12-09

- README 删除本机会话库规模（会话条数 / 磁盘占用，且三处数字互不一致）→ 改成「数千个会话 / GB 级」量级表述；
  对另一个项目的称呼改成「外部 hub 消费方」（环境变量名与契约字段不变）。

## 0.5.3 — 2026-12-09

文档-only（无代码变化）：

- **回填记账：`@earendil-works/pi-coding-agent` 的 peer 早已标 optional**（无改动）。
  `package.json` 的 `peerDependenciesMeta["@earendil-works/pi-coding-agent"].optional = true` 自包改名那版起就在，
  但 CHANGELOG 一直没记：npm 7+ 因此不把整棵 `pi-coding-agent` 装进消费者（外部 hub 消费方只 import `./core`，
  运行期 peer 由宿主 pi 提供）。已发的 0.5.3 与当前 `package.json` 一致，本行只是补账。
- **`escapeMode` 在冻结面表里标注遗留**（第 7 轮决策 3）：`export function escapeMode(env)` 已无产品调用
  （`src/paths.mjs:44`，只有导出面与用例还在）。**不删不改**：外部 hub 消费方的 `REQUIRED_CORE_API=3` 是硬校验，
  现在删会直接打断它；保留到 `CORE_API_VERSION` 抬到 4 时与 hub 同步删。README《冻结面》表补了这行。
- README 的版本陈述更正为 0.5.2（原写 0.5.0）；CHANGELOG 里的跨仓引用不再带本机路径。
- **发布面**：`homepage` / `bugs` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`。
- 依赖 pin：`pi-plugin-kit` 0.2.1。

## 0.5.2 — 2026-12-09

- `dependencies["pi-plugin-kit"]` 0.1.0 → **0.2.0**（本机同批发布）：kit 0.2.0 新增 `mergeBatch()`，精确 pin 旧版会在同一 install 里并存两份 kit；本包只用到旧叶子函数，行为不变。

## 0.5.1 — 2026-12-09

- **`/session-integrity-fork` 的让位等待有上界（P2-4）**：`src/commands.mjs` 的 `ctx.waitForIdle()` 以前无超时，
  宿主不发 settled 就一直挂着——命令看上去「没反应」，也不落任何提示。现在走 `Promise.race` 的有界等待
  （新导出 `waitTimeoutMs()`，默认 **90 000 ms**，env `PI_SESSION_INTEGRITY_WAIT_MS` 覆盖；空串/非法/≤0 回落
  默认——`Number("") === 0`）。超时只放弃**本次**让位：`notify(warning)` 说明等了多久，**不 fork、不 throw、
  不动会话文件**。`waitForIdle()` 自己抛错仍照旧向上抛。补用例 3 条（永不 settle 的假 ctx + 外层
  `Promise.race(2s)` 把「挂住」变成可断言失败 / 正常 idle 仍 fork 一次 / 上界解析默认与回落）（40 → 43）。

- **丢主瞬间不再谎报 follower（P1-7）**：主人指针心跳过期被别的进程接手后，`refreshOwner` 返 null、
  `amOwner=false`，而此前同一拍 `claimNow` 会把自己改登记成 `mode:"follower"` —— 可本轮仍在写这份会话，
  于是多写既成事实却被 `detectConflicts` 当成「跟随者」漏掉。现在守卫多一维「本轮是否在跑」`inTurn`
  （`agent_start` 置 true，`agent_settled`/`session_shutdown` 清 false，与 `writingAsFollower` 同生命周期）:
  `claimNow` 丢主时若 `inTurn` 就把 `writingAsFollower` 置 true（
  不能谎报 follower），`mode` 条件也加上 `|| inTurn`；`state()` 一并暴露 `inTurn`（排障/测试用）。
  命令面不变。补用例 2 条：回合中丢主 ⇒ `mode` 仍为 `session`；空闲丢主 ⇒ 仍为 `follower`（38 → 40）。

- **`OWNER_VERSION` 读侧校验**：此前只写不校验（`v` 写进记录但读侧不看）⇒ 升级后旧版指针会被当成
  「活主人」永远挡着新主，且不报错。现在 `readOwner` 对不认识的 `v` 返回 `null`、`ownerAlive` 判死
  （= 可接管），`refreshOwner` 也不再给不认识的指针续命。补用例 2 条：版本不符可接管（接管后写回本版
  `v`）、`claim-race-retried-out`（`attempts` 用完）不动别人的指针（34 → 36）。
- 内部：扩展 `extensions/session-guard.ts` 由 800 行单文件拆成「薄装配层（69 行）+ 3 个职责模块」：
  `src/core-loader.mjs`（core 的内容寻址副本装载 + `CORE_API_VERSION` 闸，env 在调用时读）、
  `src/guard.mjs`（状态机 + 6 个钩子，`createGuard(pi, { core })`，env 在工厂里读）、
  `src/commands.mjs`（6 条命令 + `forkEscape`，`registerCommands(pi, { core, guard })`）。
  三个模块都从副本目录 `importRuntimeModule()` 载入（同一条 jiti 按文件名缓存律），扩展不再静态 import 相对路径。
  命令名/别名（12 个注册名）、钩子集合、包导出面（`CORE_API_VERSION` 等）逐条不变；新增 2 例缝用例（守卫不串 env、
  命令面逐条锁死，36 → 38）。
- **发布面（2026-12-08 发布前收口，不 bump 版本）**：`repository`/`bugs`/`homepage` 指向 monorepo `xiaquwan1001/pi-plugins`（`directory` = 本目录）；`files` 白名单复核——`test/`、`.pi/` 内部计划、本机绝对路径、截图外泄项都不在 tarball 内；仓库根新增 `scripts/prepublish-scan.mjs`，按真实 `npm pack --dry-run --json` 清单扫隐私模式（本包 0 违规）。
- 内部：工具函数（agent 目录 / JSON 原子写 / 日志轮转 / `/proc` starttime 等）改由 `pi-plugin-kit` 提供（行为不变）。
- 内部：`core.mjs` 按职责拆成 `src/{paths,proc,claim,owner,inspect,salvage}.mjs`，`core.mjs`（92 行）只做
  re-export：`exports["./core"]` 与 57 个导出名逐条不变，`CORE_API_VERSION` 仍为 3。扩展的 `/reload`
  运行时副本相应从「单个 core.mjs」改成「整张图（core.mjs + src/）」并按全图内容命名（`runtime/core-<sha1>.mjs/`），
  CLI 直接 import 职责模块。无日志/文案/命令语义变化。
- 文档：写明 liveness 的真源只有 `owners/<key>.owner.json` 一份；`claims/` 是 0.4 → 0.5 迁移期双轨
  （退役条件见 README）；`pi-mailbox` 的 `presence/<pid>.json` 属另一个包，两者不互相替代。
- 外部消费面（拆分后必须留住的名字）：外部 hub 消费方已改成 `import … from "pi-session-integrity/core"`
  并使用 `CORE_API_VERSION` / `STATE_DIRNAME` / `DEFAULT_TTL_MS` / `sessionKey` / `canonicalSessionPath` /
  `ownerPath` / `procStartTime` / `ownerAlive` / `readOwner`（hub 里不再抄一份 key/判活副本）。

## 0.5.0 — 2026-12-07

「一个会话一个写者」：加**主人指针**，让「谁是第一个认领者」可判定；follower 只登记、不再被算成写者。

- 新增 `<stateRoot>/owners/<key>.owner.json`（`O_CREAT|O_EXCL` 建，pid + starttime + 心跳 TTL）：
  两个进程同时启动只有一家建得出来，另一家读到同一份；死主（进程不在 / starttime 不符 / 心跳过期）
  可被下一个进程接管（`adopted=true`），主人每拍刷指针，shutdown 主动让位（不必等 TTL）。
- 扩展改为**先选举再登记**：`session_start` 先抢指针；抢不到就以 `mode:"follower"` 写 claim 并提示一次
  「本会话主人是 pid X；本插件只登记、不拦输入」。每个心跳重新确认角色，主人掉线时 follower 自动接手。
- `detectConflicts` 只把**写者**算硬信号（新增 `claimIsWriter()`）；`detection.owner` / `detection.followers`
  随结果返回。follower 自己的会话不再触发「多写风险」误报。
- 新增 `electOwner()`（主人/写者/follower 三路简况）与 CLI `pi-session-integrity owner <session> [--json]`
  （无主 = 0，死指针 = 3），给 hub 与离线排障用。
- `CORE_API_VERSION` 2 → 3（`detectConflicts` 结果的语义变了：follower 不再计入 `others`）。
- **follower 一开跑回合就自我降级成写者**（`agent_start` → claim 改 `mode:"session"`，`agent_settled` 再改回）：
  「只挂着不写」不告警、「真在写」必须告警。实测：同一份会话 pid A=owner、pid B=follower 闲置 6 s
  都只看到 `writers=[A]`；给 B 发一句后连续采样 11 次都是 `writers=[A,B]`，收尾后又回到 `writers=[A]`。
- 诚实边界（写进 README）：**本插件不接管输入**。follower 只是「登记 + 提示」，它照常能写会话文件，
  所以硬保证仍是「别开第二个写者」（hub/只读跟随/上游只读 attach 才有硬保证）。

## 0.4.1 — 2026-12-07

- 修 `/reload` 崩溃：`(0,_core.detectConflicts) is not a function`。pi 的 `/reload` 只重编扩展、**不清模块缓存**，
  静态 `import { ... } from "../core.mjs"` 会一直拿到进程首次加载的旧 core。
- 穿透方式：**内容寻址副本**（`<agentDir>/session-integrity/runtime/core-<sha1>.mjs`，只在内容变化时写，最多留 5 份）。
  先试过「URL 加 `?m=<mtime>`」，实测在 pi 的加载器（jiti）下**无效**——jiti 按文件名缓存 `.mjs`、忽略查询串
  （已有回归测试钉住这个事实），所以最终换成换路径。
- 加契约版本闸：期望 `CORE_API_VERSION=2`，不符时给「先重启 pi」的明确错误，而不是半新半旧地跑。
- 扩展目录定位：pi/jiti 把扩展编成 `data:` URL，`import.meta.url` 不可用于定位（但注入 `__dirname`）；Node ESM 冒烟
  只有 `import.meta.url`。两条都试且都校验文件存在，`npm run check` 与 pi 内加载都能过。
- 新增回归测试 `test/reload-cache.test.mjs`：静态值 import core 会红；jiti 忽略查询串、换路径才重新加载（实测）；
  把 core 契约版本改成 3 后重新加载扩展必须报「版本不匹配」，改回 2 再加载必须正常。
- 新增迁移期硬信号 `legacyShadowActivity()`：仍在跑 0.3.0 的进程没有 claim 心跳，但它们仍会同步
  `session-history/<key>/meta.json`；该 meta 120 s 内更新过 ⇒ 视为「另一个活进程正在写这份会话」。
  实测抓到真实双写现场（同一会话：新进程 claim + 老进程 legacy-shadow）。旧库清干净后信号自然消失。
- 旧影子库按用户确认删除：4564 个目录 / 2.26 GB（`legacy --purge`；残留的 0.3.0 进程会短暂重建，全部退出后再清一次）。
- 共 27 项测试。

## 0.4.0 — 2026-12-07

- **重定位：会话历史镜像 → 多进程同写守卫**。删掉每个会话一份的影子副本（`sync`/`syncAll`/`baseline`/
  `restore`/`salvageFile`/`pruneShadows`/快照归档），`CORE_API_VERSION` 1 → 2。
  依据：硬件已稳（崩溃损失口径过时），断电损失由夜间收尾 agent（`pi-auto`）兜；2.3 GB 全库镜像没有收益。
- 新增 claim 心跳（`session-integrity/claims/<key>-<pid>.json`，一进程一文件，pid + starttime 校验，
  过期/进程退出即失效；token 只删自己的登记）。
- 新增 `/proc` 写者检测：只看 O_WRONLY/O_RDWR 的 fd（只读者不算），只抓长持有者。
- 新增「空闲期增长/截短」软信号：**只报告不行动**（pi 自己也可能追加，误报代价高）。
- 冲突时的临时措施：一条告警 + 一份分歧点快照（`conflicts/<key>/<ts>-divergence.jsonl.gz`，同 episode 幂等）
  + `session_before_switch` 拒绝切进「正被别人写」的会话（`PI_SESSION_INTEGRITY_CANCEL_SWITCH=off` 可关）
  + 命令 `/session-integrity-fork` 让位到新会话文件（事件钩子拿不到 `ctx.fork`，这一步只能由命令触发）。
- 命令：`/session-integrity`、`-check`、`-fork`、`-conflicts`、`-legacy`、`-audit`；
  `-restore`/`-prune` 随副本机制退役（`/session-guard*` 别名保留）。
- CLI：`status|scan|claims|conflicts|legacy|audit|inspect|repair`；`legacy --purge` 才删旧影子库（默认 dry-run）。
- 保留：尾半行修复（只截最后一条没写完的行，孤儿字节落 `repairs/`），以及只读的 `inspect`/`audit`。
- 测试重写为 23 项：真子进程 claim/PROC 判定、快照幂等、软信号不动手、修尾不留副本、旧库清理，真 pi e2e 两条。

## 0.3.0 — 2026-12-07

- 命令正名 `/session-integrity*`（`-check` / `-restore` / `-audit` / `-prune`），`/session-guard*` 保留为别名。
- 环境变量正名 `PI_SESSION_INTEGRITY_*`；`PI_SESSION_GUARD_*` 仍被接受（新前缀优先）。
- 新增 `pruneShadows()` / CLI `prune`：盘点影子库，孤儿影子（原会话已删）默认只报告，显式 `--delete-orphan-days N` 才删。

## 0.2.0 — 2026-12-07

- `baseline`：给整个已有会话库一次性建影子（只读原文件；本机 4533 个 / 2.3 GB / 4.3 s，幂等）。
- 新鲜度闸 `PI_SESSION_INTEGRITY_FRESH_MS`（默认 5 s）：修尾/整份抢救对刚被写过的文件不动，
  `audit` 把这类文件单列 `writing`。

## 0.1.0 — 2026-12-07

首个版本：以「会话历史完整性」取代单写者锁。

- `core.mjs`：增量影子副本（只追加完整行）、`meta.json` 原子写、缩水/换 inode 时归档旧影子并重建基线。
- `repairTail()`：把不完整的尾行孤儿字节先落证，再截到最后一个 `\n`（阻止「半行 + 新 JSON 粘连」）。
- `inspect()`：NUL 行 / 不可解析行 / 可抢救行 / 尾半行。
- `salvageLine()` / `salvageFile()`：抢救「崩溃半行 + 下一次追加」粘连出的完整条目（dry-run 默认）。
- `restore()`：影子 + 快照按 `id` 去重重建，默认写新文件，`--in-place` 先备份。
- `auditSessions()`：离线全库扫描，出损坏/可恢复清单。
- 扩展：`session_start` 自检+追平、`agent_settled` / 每 30 s / `session_before_compact` / `session_shutdown` 同步；
  `session_before_switch` 在打开目标会话前修尾 + 抢救粘连行（不 cancel 切换）；
  命令 `/session-guard`、`/session-guard-check`、`/session-guard-restore`、`/session-guard-audit`。
- CLI：`pi-session-integrity status|audit|inspect|sync|baseline|repair|salvage|restore`。
- 新鲜度闸（`PI_SESSION_INTEGRITY_FRESH_MS`，默认 5 s）：`repairTail` / `salvageFile --write` 对刚被写过的文件
  一律不动（否则会截掉活进程正在追加的行）；`audit` 把这类文件单列为 `writing`，不计入损坏。
- **不持锁、不弹窗、不拦输入**（无 `input` / `user_bash` / `agent_start` 钩子，静态单测钉住）。
- 退役：`pi-session-lock` 0.7.2 与 `pi-session-follow` 0.1.2（本仓库同批删除；外部 hub 消费方自动回落到自带的
  `session-lock-fallback.mjs`，`lockSource=fallback`，非错误）。
