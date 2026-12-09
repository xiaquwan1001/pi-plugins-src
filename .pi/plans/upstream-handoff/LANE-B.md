# LANE-B · fabric-runtime/pi-fabric 上游接管提案（resume）

只读调研 + 本地成稿。未对上游做任何写操作。上游仓库：https://github.com/fabric-runtime/pi-fabric
实测时间 2026-12-08；上游 main `0.149.3`，用户安装 `0.139.0`（落后 10 个 release）。

## 上游画像

**规模/活跃度（`gh api repos/...` 实测）**：369 stars · 41 forks · 18 open issues · pushed_at `2026-12-07T11:14Z`。单人维护为主（HyphaDev 是回 issue/合 PR 的人），但外部 PR 常态化合并。

**已有 issue 核对（逐关键词，`gh issue list --state all --limit 200` + `search/issues`）**

| 关键词 | 结果 |
| --- | --- |
| resume / resumable / child session / persistence / checkpoint | 无同题 issue（surfaced 的只是 mesh resume、模型 pin 等无关条目） |
| crash recovery | 仅 #385（UI 崩溃，无关） |
| 最接近的一条 | **#314**「Reattach built-in durable worker runs after the resident host restarts」，`CLOSED 2026-10-29`，HyphaDev 回：「Fixed by **#320**, released in 0.130.0」 |

- **#314 与本提案的关系**：它要的是 *`pi-durable` 子进程在 resident host 重启后重新挂接*；本提案要的是 *explicit `pi` 一次性子进程在被打断后带着自己的 transcript 继续*。上游**已做完前者、明确排除后者**（见下）。#314 是「同类需求上游确实收过并且自己实现了」的最佳先例，也是「收的时候做成 opt-in 开关」的证据。
- 其它相关但不同：#481（`CLOSED` 未合，`HarnessOptions.env`）、#441（`OPEN`，child 工具白名单，无关）、#169（`OPEN`，外部贡献者贴 roadmap FYI，维护者不反感外来输入）。

**贡献流程**：根目录**无 CONTRIBUTING.md**，`.github/` 只有 `FUNDING.yml` + 3 个 workflow，**无 issue 模板**。真正的契约是 `AGENTS.md`：必须 `bun run build`（Pi 跑 `dist/` 不跑 `src/`）、**禁止跑全量测试**（`check:fast`/`test:affected`/`test:related`）、增量校验 `assert:lazy-graph`。另有 `docs/decisions.md` 与 RFC 风格 issue（#24 标题带 `RFC:`）。

**外部 PR 合并率（近 30 天，`created:>=2026-11-07`）**：41 个 PR，39 个 MERGED（95%）。按作者：chrisgoddard 25/25、HyphaDev 7/7、e4779 5/5、dalamudx 1/1、monotykamary 2/1、nbaertsch 1/0 → **非维护者 PR 大量合并，无门禁壁垒**。

**上游是否已在做（代码/文档证据，全部直读 main）**

1. `agents.resume` **已存在**，但只在 hosted `AgentService`：`src/agents/service.ts:206-210`，错误串「Hosted agents.resume is unsupported」；schema 仅在 `src/agents/service-schema.ts:47` 注册。**guest 面（`agents.*` in `fabric_exec`）无 resume**（`docs/agents.md` 全文无该 API）。
2. `childSession` / `childSessionId` **存在但语义不同**：`src/agents/types.ts:461`、`src/agents/runner-protocol.ts:100` 指的是 routed child question 的「真实 Pi session id」，不是「给 child 一个可续的 session」。`resumableRun` 零命中。→ 用户插件新增的 `agents.childSession` 这个**名字在 guest 面上是空的**，可与上游概念冲突，提案里应改名或显式对齐。
3. **同型能力已为 `pi-durable` 实现**：`src/agents/manager.ts` 提交 `74c9f4a`（2026-10-29）「give pi-durable workers an opt-in session file that survives relaunch」；配置 `agents.durableWorkerSession`（`docs/configuration.md:703`）、`agents.durableWorkerRecovery`（`:702`）、`docs/durable-pi.md` §"Opt-in: a session file for pi-durable workers"。
4. **但一次性 `pi` child 被显式排除**：`docs/configuration.md:719`「Fabric children run with `--no-session`（a `pi-durable` child with `agents.durableWorkerSession` keeps its session file …）」；`docs/durable-pi.md:139`「**Explicit `pi` children keep `--no-session` either way.**」
5. **上游自己承认这个坑**：`src/agents/manager.ts:445-448` 注释——resume 时给的是「the original task plus a bounded note naming the interruption, **so a Pi child without a session file picks up where the stopped attempt left off instead of restarting blind**」，note 前缀正是 `[Fabric continuation]`（`manager.ts:458`）。`docs/agents.md:588`：被打断的 worker 会「relaunch the same run in the same directory, hands the child a continuation of the task…**Three resumes bound one run**」。

→ 也就是说：**重试机制上游有、session 文件上游有、两者相乘（一次性 `pi` child 用 session 文件续跑）上游没有，且文档里写明了不做。** 用户的 overlay 做的正是这个乘积，且复用了上游自己的 `[Fabric continuation]` 约定与「三次 resume」预算。

## 判定

**结论：不是「已 in roadmap」，也不是「明确不做」，而是「半实现 + 显式排除」——最准确的定位是「收 PR，但要做成 opt-in、且要维护者先点头方向」。**

证据链：
- 「已在做一半」：`agents.durableWorkerSession` + `durableWorkerRecovery` 已落地（`configuration.md:702-703`，0.130.0 起），说明维护者已认「子进程该有自己的 session 文件」，只是划给了 `pi-durable`。
- 「明确不做」不成立：无被拒 issue、无 wontfix；`durable-pi.md:139` 只是**当前边界陈述**，没给理由。
- 「收 PR」有强先例：#314 → #320，外部需求由维护者自己实现并发布；近 30 天 39/41 PR 合并。
- 风险点（必须写进提问）：维护者偏好 **opt-in 开关**（两个 `durableWorker*` 默认全 `false`）与 **不重放不确定副作用**（`durable-pi.md` Recovery boundaries；#320 body「settles `indeterminate` instead of putting two writers on one journal」）。所以不能主张「默认开启」或「重放任意 `fabric_exec` 续跑」。

因此行动顺序：**先发 issue 对齐方向与命名，再按维护者认可的最小切片提 PR，不要直接甩 PR。**
## issue 正文

> 词数 331（含标题）。唯一需作者填的数字是 `{N}`（本 lane 无本地 run/日志证据 → **未验证**）。
**Title:** "Make an interrupted `pi` child resumable: a session file for one-shot children, mirroring `agents.durableWorkerSession`"

```markdown
## What happens today

A `pi` child runs with `--no-session`. When it is interrupted mid-run — watchdog kill,
run deadline, SIGSEGV, host restart — the manager relaunches the same run and hands it
`resumeTask()`: the original task plus a bounded `[Fabric continuation]` note. The child
is not blind, but it has no transcript, so everything it already read, edited and
concluded is re-derived from prose. Three resumes bound one run, so the loss compounds.

`agents.durableWorkerSession` already solves this shape for `pi-durable`: a private
`durable-session/session.jsonl` in the run directory, reattached by
`durableWorkerRecovery`. `docs/durable-pi.md` then says "Explicit `pi` children keep
`--no-session` either way." That sentence is what I am asking about.

## A prototype exists

I did not want to file a wish. Against 0.139.0 I built and ran an overlay that gives each
`pi` child `<runDir>/child-session/session.jsonl` and adds a guest
`agents.resume({ id, task? })` that reopens it: same run id, same cwd/model/tools, a
continuation note instead of the original task. Measured {N} runs on 0.139.0 with the
same run id and the same transcript after resume, three manual resumes per run, plus
`retention.resumableRunMs` and cross-host adoption. It is a dist overlay only because the
change spans a new module, the manager, the config schema and the guest surface — it is a
5-patch series, not a rewrite.

## What I would like to know

1. Is a resumable `pi` child wanted? Or is `residency: "durable"` the intended answer and
   the sessionless one-shot child deliberate?
2. Where should the session live — the run directory like `durable-session/`, or the
   persistent run root? Should this be `durableWorkerSession` widened to `pi`, or a
   separate opt-in (`agents.childSession`)?
3. How should resume interact with the watchdog and the run deadline? Today a timeout is a
   policy verdict and stays terminal; my prototype only resumes stops the manager already
   treats as recoverable.
4. I would rather send a native PR than keep shipping an overlay. What is the smallest
   slice you would accept first?
```

## 结论

**若上游收（判定倾向）——最小可合并切分，按 `AGENTS.md` 的增量校验规矩排：**

1. **落盘**：`agents.durableWorkerSession` 语义扩到 `pi` runner，或新增 `agents.childSession`（默认 `false`），launch 时写 `<runDir>/child-session/session.jsonl`（`0600`/目录 `0700`），把 `--no-session` 换成显式 `--session <file>`。**不碰任何 resume API**，最可能先被收；同型测试骨架在 `tests/persist-session.test.ts`，加 `tests/persist-session-pi.test.ts` 即可。
2. **续跑入口**：guest 面暴露 `agents.resume({ id, task? })`，直接复用 `manager.ts` 的 `#resumeStopped` + `resumeAttempts` 预算（已有「三次」上限，别另造计数），续跑提示沿用 `[Fabric continuation]`，但**不再重发原始 task**（原始 task 重发会让续跑 child 重吐已完成输出——这是用户 patch `0004` 的核心发现，值得作为 PR 说明里的设计理由）。
3. **配置 schema + 文档**：`docs/configuration.md`（`agents.*` 段）、`docs/agents.md:588` 那段 resume 语义、settings UI（用户 patch 改过 settings，说明是必需项）。
4. **retention**：`retention.resumableRunMs` 与 run 清理，放最后，可独立 PR。
5. 顺带修文档矛盾：`docs/agents.md:474`「Neither restores arbitrary `fabric_exec` continuations」在切片 2 之后需要一句限定。

**若上游不收（或 30 天无回应）——npm 侧处置：** 用 npm 的 deprecate 子命令收口，保留包名与已装用户（可逆、不 404），文案一句话：
> `Deprecated: pi-fabric ships an opt-in child session natively — see fabric-runtime/pi-fabric. This overlay only matched pi-fabric 0.139.0 and silently no-ops on newer releases; uninstall it and use the upstream option instead.`

**两条硬提醒：** (a) 上游 main 已到 `0.149.3`，overlay 锁 `0.139.0`，`patches/000*.patch` 大概率已不能 `git am` 干净应用 → 提 PR 前必须 rebase 到 main 重跑构建；(b) `agents.childSession` 在 guest 面是空名，但与 `childSessionId`（routed child question 的真实 session id）近义，提案已改为「问维护者命名」，别在 PR 里硬塞。

## 矛盾 / 未验证

- **未验证：`{N}` 个 run 的实测数字**。`~/.cache/pi-fabric/runs/` 为空，`~/.pi/agent/sessions/--tmp-fabric-resume-smoke--/` 为**空目录**，仓库内无测试日志。发 issue 前请作者补一个真实计数，否则删除该分句——**不要编造**。
- **矛盾（需注意，不冲突）**：任务背景说「上游 one-shot child 用 `--no-session`」，准确表述应是「**explicit `pi` runner 的 child** 用 `--no-session`；默认 runner 是 `pi-durable`，它有 journal 恢复 + opt-in session 文件」。用户 README 的「重新派生 child、丢全部上下文」对 `pi` child 成立，对默认 `pi-durable` child 只部分成立（journal 恢复 messages，但不恢复 extension 状态，除非开 `durableWorkerSession`）。**提案若按 `pi`-only 写是准确的；若写成「所有 child」会被维护者当场纠正。**
- 未查：GitHub Discussions 是否启用——`gh` 无该数据，标 `未验证`；不影响判定（issue 通道明显在用）。#481 关闭原因未细看，仅作反例列出，不用于结论。

## 来源

- 保留：repo meta（`gh api repos/fabric-runtime/pi-fabric`）— stars/forks/18 open/pushed_at 一手数据。
- 保留：#314 + PR #320 — 同型需求先例 + 「opt-in、不重放不确定副作用」的设计偏好。
- 保留：`docs/durable-pi.md:139` — 「Explicit `pi` children keep `--no-session` either way」，本提案成立的关键一句。
- 保留：`docs/configuration.md:702-703,719` — 两个 `durableWorker*` 开关语义与 `--no-session` 现状。
- 保留：`src/agents/manager.ts:445-464` — `resumeTask()` 注释 + `[Fabric continuation]`，上游自认「child without a session file」缺口。
- 保留：`docs/agents.md:474,588` — resume 语义、三次上限、不重放任意 continuation。
- 保留：`AGENTS.md`（实际贡献契约）+ 近 30 天 PR 列表（39/41 合并）。
- 拒绝：`service-schema.ts`/`service.ts` 全文引用（只需支撑「hosted-only resume」）；#441/#309/#430 等 session 关键词噪音 issue；`api.github.com` 裸 curl（按要求全走 `gh`）。
