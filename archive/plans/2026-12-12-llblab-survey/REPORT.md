# llblab 的 Pi 插件族调研：可借鉴 / 要避开

- 时间：2026-12-12
- 对象：`github.com/llblab` 的 8 个 pi 相关仓，浅克隆在 `/tmp/llblab/`（只读，未提交）
- 触发：pi-grow-loop issue #1 讨论；作者问「想比较做法」
- 方法：4 条 researcher lane（L2 一次完成、L1 第二次完成；L3 连两次 502、L4 一次 502 ⇒ 这两条由主会话自己读）
- 体量实测（`wc -l lib/*.ts`）：pi-actors 26,050 · pi-telegram 122,658 · pi-state-flow 14,572 · pi-codex-usage 2,139

## 0. 全景

| 仓 | 层 | 说明 |
|---|---|---|
| pi-actors | 执行/编排 | `Run = Recipe + Trace + Control`；`actors_spawn/inspect/control/notify` |
| pi-telegram | 通道 | 一个 bot token → 本地 leader + 多 follower，Threaded Mode 一实例一 Thread |
| pi-state-flow | 状态/记忆 | 六语义平面 + Off/Memory/Flow 三模式 + Baseline/fork 复制 |
| skills | 语义 | Dream Skills 集合（semantic-atlas / re-review / release-flow …） |
| pi-grow-loop | 纯 Skill | 1.0.0 删掉调度器，只剩 loop/while-true/grow/drying 四个 SKILL.md |
| pi-kit | 分发 | exact pin 的捆绑包，7 扩展 + skills，全自动升级流水线 |
| pi-clean-room | 隔离 | `/clean-room` 起一个只加载显式选择资源的嵌套 Pi |
| pi-codex-usage / pi-claude-usage | 状态栏 | 配额读数 + `/fast` 开关（共用 pi-command-fast） |
| pi-command-fast | 共享库 | 多扩展共用一个 `/fast` 的进程内仲裁（不是扩展） |

共同工程骨架（**每仓一致，本身最值得抄**）：`AGENTS.md`（契约+已验证洞见）/`BACKLOG.md`（带 Exit 判据的任务图）/
`CHANGELOG.md`（每节 ≤8 条 outcome、每条 ≤512 字符）/ 薄 `index.ts` 只 re-export / `lib/` 一模块一关注点且
测试同名镜像 / `scripts/build-dist.mjs --check`（构建物可复现）/ 单入口 `npm run validate`
（typecheck → build:check → test → import check → audit → pack:dry）/ `.github/workflows/{validate,release}.yml` /
npm trusted publishing（OIDC、只从 main、tag 不回退、不 force push）。

## 1. 可借鉴（按对我们的价值排序）

1. **交付三相位 `pending → queued → presented`**（pi-actors `lib/run-delivery.ts`、`docs/coordinator-delivery.md`）。
   只有 `presented` 才打 handled marker；`delivered ≠ handled`、`accepted ≠ 进了模型上下文`。
   → 直接命中我们 `pi-auto/src/units/boot/index.ts` 自认的「`sendUserMessage` 返回 void ⇒ 投递成功不可观测」：
   我们现在把「发出」当「送达」。wave 落盘件加 `presented` 相位即可闭合。
2. **admission journal + 单调 offset**（pi-telegram `lib/journal.ts`、`docs/architecture.md:485` 起；发布顺序
   `journal → 单调 offset → worker 信号`）。→ 我们 `pi-wechat-gateway` 的 inbound-queue rename-claim 与
   `pi-mailbox` 的 delivered-ids 是两套没有游标的机制，重复投递就是从这里长出来的。
3. **`commit-unknown` 冻结**（pi-telegram `docs/delivery.md` 失败枚举）：非幂等调用结果未知时禁重放、只对账。
   → 我们 outbox「失败重试 N 次」会把已经发出去的微信消息再发一遍。
4. **deliveryId 与 attempt fence 分离**（`docs/multi-instance-bus.md`）：稳定 id = (kind, source update_id,
   稳定 binding)；generation 只做本次尝试的栅栏。→ `pi-mailbox` 幂等键绑文件名/pid，重启即换键。
5. **有界去重窗口 + 诚实自述边界**（24h / 4096 条，文档明写 bounded at-most-once，不假装 exactly-once）。
   → 给我们的 `delivered-ids.json` 一个能写进文档的边界。
6. **leader + claim/lease + 非等待互斥 + fenced publication**（pi-codex-usage `lib/usage-store.ts`，229 行，
   多实例共享一次刷新）：每次判权**重读文件**不用内存 flag；写入先 claim（owner+claimId+lease），
   发布时校验 claim 仍有效；互斥用 `node:sqlite` 空事务（进程死即释放）；锁失败 = 拒绝请求；网络在临界区外。
   → 我们任何「多进程共享一个状态文件」的地方都能直接套这个最小协议，比自造锁靠谱。
7. **canonical file lock**（pi-actors `lib/file-state.ts`：realpath 归一、30 s stale、按路径规范锁、原子替换）。
   → `pi-reload-queue` 的 pending 是纯内存，reload 即丢。
8. **命令仲裁库**（pi-command-fast：`Symbol.for` + `WeakMap` keyed by `ctx.sessionManager`，不是扩展，只注册一次
   `/fast`，按 `invocation.model.provider` 分派，shutdown 时 release）。→ `pi-plugin-kit` 可做窄版，解决多扩展
   抢同一个 `/命令`；它自己明说**不解决跨进程**，任何共享状态仍得另搞。
9. **AGENTS.md 用 Trigger/Action 写领域契约**（pi-codex-usage：每条「Trigger: 改 X 时 / Action: 必须…」），
   加上 `tests/invariants.test.ts` 双向检查「lib 模块同名测试镜像、每个 suite 有唯一生产 owner 或写明例外理由」。
   → 我们 `rules/*.md` 有判据、缺「测试与生产模块一一对应」这类机检。
10. **pi-kit 的钉版本分发 + 升级流水线形状**：只读准备 job 不带 secrets → 编译期拒绝任何脚本/资源/包集合变更 →
    独立 writer runner 只接收 4 个文件（package/lock/README/CHANGELOG）并逐条拒收额外路径、符号链接、
    隐藏回退 → 并发改动即拒、永不 force push。`scripts/validate.mjs` 校 pins/bundledDependencies 双别名/
    README 版本表/扩展指针目标一致/打包内声明的资源确实存在。
    → 我们 `registry.tsv` 的「登记 + 退役」纪律可吸收三点：**打包后核对声明资源真的在包里**、
    **README 版本表与 pin 机检交叉**、**发布只从 main 的 OIDC**。

## 2. 要避开的坑（都已实测/有文档证据）

1. **复杂度本身就吃掉收益**：26k / 122k 行 lib；交付批次上限 48 KiB / 64 行 / 256 成员「互相让位」；
   「每个事实的不可用都要带独立理由字段」。他们是在给「同 UID 并发 + 中途崩溃」建模，我们多是单人前台会话。
2. **协作式保证 ≠ 沙箱**：`docs/run-record-and-completion.md` 反复声明同 UID 绕过锁的写入方「不在保证内」，
   `.run-state.json` 的目录所有权是 marker 自证（可伪造）。别把这类 marker 当安全边界（我们 `pi-file-write-guard` 同理）。
3. **leader 是硬单点，且队列私有不可见**：所有 follower 的 Bot API 过 leader；没有全局队列视图，跨实例搬队列
   要专门的 `queue-handoff-v1`（token + CAS + ACK）。→ 我们要多实例，选「共享状态 + lease」而不是「私有队列 + leader」。
4. **没有 exactly-once，他们自己举证了重复副作用**：proxy 丢 ACK 字节 ⇒ 下次重试让授权过的 callback handler 被调两次。
5. **不 fsync、不 flush 父目录 ⇒ 不许说「掉电持久」**（`docs/architecture.md:485` 原文自认）。我们文档里说
   「落盘」时也得守住这条口径：进程级崩溃可恢复 ≠ 掉电可恢复。
6. **钉版本 + 全自动 major 升级**：README 自己写「exact versions and successful packaging checks do not establish
   extension safety」。我们 registry 的人工登记在这点更好，别照搬全自动放行。
7. **`authority` 语言过量**：state-flow 的 scope-selection-contract 满篇「X grants no Y authority」，
   可读性和评审成本都很高（`docs/` 共 3,189 行）。我们 rules 的「一条 ≤2 行」是更对的方向。
8. **纯 Skill 包的判据不可执行**：pi-grow-loop 1.0.0 把调度降级成语义词汇后，运行期无法判断「会不会继续」——
   这正是他们 issue 里还挂着的 open 项。别把可执行判据换成措辞。
9. **跨平台承诺与实测脱节**：多处写明「未在 macOS/Windows 实测」，却已背 Windows 命名管道/CIM 查询包袱。
10. **SKILL.md 能到 377 行**（release-flow）——与我们的索引制 + 短条目相反。

## 3. 值得吸收的「思维方式」（不涉及代码）

- **一条事实只写一处**（one entity, one place；链接而非复述）——我们 `rules/` 的分工已是这个方向。
- **证据分级**：implemented / tested / released / deployed / observed 分开说，不混成一个「做完了」。
  与我们的 `criterion-self-proof` 同构，但他们的词更硬（`accepted ≠ entered model context`）。
- **授权与自主分离**：BACKLOG 明写哪些 cohort 可自主选、哪些（push/release/loaded-host 观察）需显式授权；
  并且「一个子任务完成不等于它的 checkpoint 完成」「其它 cohort 能推进不代表 gated 任务算完」。
  → 可以抄进我们的 `.pi/plans` 约定：gate 与 cohort 分离，别用「别的 lane 绿了」给 gated 项记分。
- **sterile releases**：不发「已接线但永不激活」的死代码，Git 历史即归档。

## 4. 结论（不建议做的事）

1. **不把 pi-actors 加进依赖**：API 面太宽（26k 行、多把锁、三套 sidecar），只借三种模式——交付三相位、
   canonical 文件锁、命名账本/generation fence。
2. **不引入新运行时**：他们用 `node:sqlite` 空事务做互斥（Node ≥22 自带），这点反而可借，不需要 native 扩展。
3. **不照搬全自动升级与满篇 authority 文档**。

## 5. 若要落到我们自己仓里，优先级

| 优先 | 动作 | 落点 | 验收 |
|---|---|---|---|
| 1 | wake/boot 投递加 `presented` 相位 | `pi-auto/src/units/boot`、`src/kit/wake.ts` | 投递失败不再算送达；审计里能区分 sent/presented |
| 2 | outbox 引入 `commit-unknown` | `pi-wechat-gateway` 发送路径 | 结果未知时不重发，只写对账项 |
| 3 | journal + 单调 offset 取代 rename-claim | `pi-wechat-gateway` inbound、`pi-mailbox` | 同一入站消息在重启/并发下只投一次（有界窗口内） |
| 4 | 共享状态租约协议（claim/lease/fenced publish） | `pi-hub-status` 或任何多进程共享文件 | 双实例并发只一个写者，锁失败即拒绝 |
| 5 | 打包后核对声明资源 + README 版本表交叉 | `pi-plugin-kit` / `tools/verify.sh` | 新增一条 `--check` 断言，坏值必红 |
