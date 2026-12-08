# design-session — pi-auto / pi-reload-queue / pi-mailbox / context-meter / pi-session-integrity 设计审计（只读 · 2026-12-08）

范围：5 包 + 接缝方 `~/pi-hub-suite/pi-hub`（只读）。只报 delta/漂移/仍未修；第 6 轮结论标注「复核仍成立 / 已失效」。
基线：`npm test -w <pkg>` 全绿 175 pass + 1 skip（pi-auto 61 / reload-queue 17 / mailbox 50+1skip / context-meter 13 / si 34）。

## 结论
- **Q1 唯一主人成立**：`pi-reload-queue` 不落盘（`pi-reload-queue/extensions/pi-reload-queue.ts:38` 进程内 state）；`context-meter` 零写入面（`context-meter/extensions/pi-context-readout.ts:20` 只 import 类型，全文无 `fs`）；会话状态只有一处写口（`pi-auto/test/pi-auto.test.mjs:674`）；owner 指针只有 si 写（`pi-session-integrity/src/owner.mjs:52-70`，hub `src/session-owner.mjs:12` 自称「一个字节都不写指针」）。
- **Q1 新 delta（P1，接缝）**：hub 自己实现「往会话信箱投递」（`~/pi-hub-suite/pi-hub/src/session-owner.mjs:251-285`），未复用已导出的 `pi-mailbox/contract`，且两处与契约漂移：`mailboxRoot()` 不展开 `~`（`:243-250` vs `pi-mailbox/src/paths.mjs:23-40`）⇒ `PI_MAILBOX_DIR=~/mbox` 时写/读不是同一目录（静默丢信）；payload 无 `expiresAt`（`:270` vs `pi-mailbox/src/contract.mjs:105-119`）⇒ 绕过 pi-mailbox「pid 复用别把旧指令当新消息」的拦截（`pi-mailbox/src/delivery.ts:216-226`）。
- **Q2 宿主面干净、上轮越界已消除**：`rg -n 'as unknown as|as any|resetLeaf|ReadonlySessionManager|dist/core'` 在 5 包 `src|extensions` 只命中 `pi-auto/src/kit/schedule.ts:16`（Node timer handle 的 `unref`，非宿主面），第 6 轮 §1.2 那类逃逸在本 5 包 **已消除**；`pi.sendUserMessage`/`ctx.reload()`/`getContextUsage()`/`isIdle()` 与 1.8.0 声明一致（`dist/core/extensions/types.d.ts:261,273,347,359,1320`，`terminate` 见 `:1125`）。
- **Q3 落盘 3 包、口径不一**：`pi-auto` → `state/auto/{session-<pid>.json,timers/<pid>.json,bg/<pid>.json,bg/<id>/{out.log,rc},audit.log}`（`pi-auto/src/kit/paths.ts:37-53,73-80`）；`pi-mailbox` → `~/.pi/agent/mailbox/{presence,inbox,logs}`（`pi-mailbox/src/paths.mjs:38-70`）；`pi-session-integrity` → `session-integrity/{owners,claims,conflicts,repairs,runtime}`（`src/paths.mjs:62-88`）。有版本字段的只有 mailbox（`CONTRACT_VERSION=1`，`src/contract.mjs:32`）与 si 的 `OWNER_VERSION=1`（`src/owner.mjs:23,54`）——**后者只写不校验**（读侧 `ownerAlive` `:37-44` 与 hub `src/session-owner.mjs:160-174` 都不看 `v`）；pi-auto 无版本字段，靠 `pid+cwd+procStart` 身份闸（`src/kit/state.ts:74-97`）。坏文件一律 fail-open：`readJson→null`（`src/paths.mjs:126-132`）、mailbox 扣 `.bad`（`src/delivery.ts:199-206`）。
- **D5 未修项仍未修**：原子 JSON 写仍有 4 份（`pi-auto/src/units/{timer,bg}/store.ts:64-66,:53-55`、`pi-session-integrity/src/paths.mjs:133-142`、**外加 `pi-mailbox/src/contract.mjs:44-63`**），registry 只列前 3 处（`registry.tsv:55`）；`/proc` 解析**复核仍成立**已收敛到 kit（`pi-plugin-kit/index.mjs:116`、`pi-session-integrity/src/proc.mjs:8-15`）。
- **门与注释不符（新）**：`pi-plugin-audit` 的 kit lane 注释写「`/proc` stat 解析与原子写在 kit 之外不再出现」（`.pi/plans/plugin-audit-20261208/gate.sh:166`），实际只有 `notgrep ... '/proc...'`（`:171`），**没有原子写判据** ⇒ 4 份副本不会被抓（第 6 轮 review P2#2 只改了 registry/README 措辞）。
- **Q4 覆盖缺口 3 处**：`/auto on|off` 的 TUI 分支从未被调用（`pi-auto/test/pi-auto.test.mjs:428` 只跑 `status`，代码 `switch.ts:169-181` 且**不**调 `wakeIdleNow`，与工具分支 `:139` 不一致）；`drainInbox` 坏件→`.bad`（`pi-mailbox/src/delivery.ts:199-206`，测试里 `.bad` 全是手工造的，`presence.test.mjs:195`）；`tryClaimOwner` 竞态用尽 `claim-race-retried-out`（`pi-session-integrity/src/owner.mjs:83`，`rg` 在 test 里 0 命中）。`rearmAfterStart` 的 `new|fork` 理由无独立用例（`start.ts:28`；`reload*`/`resume`/`startup` 已由 `pi-mailbox/bin/contract-check.mjs:746-770` 覆盖）。
- **Q5 结构性建议只剩一处**：`pi-session-integrity/extensions/session-guard.ts` 仍 800 行、单 default export，内联 6 条命令 + `forkEscape`（`:590-790`）与运行时副本装载（`:31-151`）；core 已拆（`core.mjs:92` 行）但扩展没拆。

## 逐项台账

| 问题 | 证据 path:line | 严重度 | 建议动作 | 验收命令 |
|---|---|---|---|---|
| hub 投递自实现，`~` 不展开 + 无 `expiresAt` | `~/pi-hub-suite/pi-hub/src/session-owner.mjs:243-250,268-272` vs `pi-mailbox/src/paths.mjs:23-40`、`pi-mailbox/src/contract.mjs:105-119` | P1 | hub 声明 `pi-mailbox` 依赖并调 `contract.writeMessage`（与 D4 用 `core` 同一做法）；`expandHomeTilde` 一并复用 | `cd ~/pi-hub-suite/pi-hub && PI_MAILBOX_DIR='~/mbox' node -e "import('./src/session-owner.mjs').then(m=>console.log(m.mailboxRoot()))"` → 期望 `$HOME/mbox` |
| 原子写 4 份副本（含 mailbox，registry 未列） | `pi-auto/src/units/timer/store.ts:64-66`、`units/bg/store.ts:53-55`、`pi-session-integrity/src/paths.mjs:133-142`、`pi-mailbox/src/contract.mjs:44-63`；`registry.tsv:55` | P2 | pi-auto/si 改调 `kit.writeJsonAtomic`；mailbox 的契约出口保留但 registry 补一行说明「契约出口的第二真源」 | `rg -n 'renameSync' pi-auto/src pi-session-integrity/src \| wc -l` → 期望 0 |
| gate 声称机检原子写、实际没有 | `.pi/plans/plugin-audit-20261208/gate.sh:166` vs `:171` | P2 | 要么加 `notgrep 'renameSync'`（带 mailbox 白名单），要么删该半句注释 | `bash .pi/plans/plugin-audit-20261208/gate.sh --lane kit --fast` 后 `rg -c 'renameSync' .pi/plans/plugin-audit-20261208/gate.sh` >0 |
| pid 判活 4 份（pi-auto 两处未用 kit，虽已依赖） | `pi-auto/src/units/timer/store.ts:73-82`、`units/bg/store.ts:67-76`、`pi-plugin-kit/index.mjs:116`、`pi-mailbox/src/presence.mjs:42-49` | P2 | pi-auto 两处改 `kit.pidAlive`（注意 kit 版本对 `EPERM` 判死，需先确认语义再换） | `rg -n 'process.kill\(pid, 0\)' pi-auto/src \| wc -l` → 期望 0 |
| `OWNER_VERSION` 只写不校验（第 6 轮 §2.1 的 hub 侧已 fail-open，core 自身仍不校验） | `pi-session-integrity/src/owner.mjs:23,54` vs `:34-44`；hub `src/session-owner.mjs:160-174` | P2 | `ownerAlive`/`readOwner` 加 `owner.v === OWNER_VERSION` 判据（不符=死主可接管），并加用例 | `rg -n 'OWNER_VERSION' pi-session-integrity/src pi-session-integrity/test` 出现读侧判据 |
| `/auto on` 与 `auto_switch on` 两实现、行为不一致且 README 覆盖两者 | `pi-auto/src/units/session/switch.ts:139` vs `:169-181`；`pi-auto/README.md:43` | P2 | 命令 handler 同样调 `wakeIdleNow` + notify「已叫醒/只置位」 | `rg -c 'wakeIdleNow' pi-auto/src/units/session/switch.ts` → 期望 ≥2 |
| mailbox 的 legacy `from:"pi-auto"` 合并/去重与 pi-auto waker 同一语义两份 | `pi-mailbox/src/delivery.ts:100-140,255-300` vs `pi-auto/src/kit/wake.ts:54-63`；`pi-mailbox/contract.md:154` 已定 legacy | P2 | 把该分支标 `legacy` 并在 contract-check 加「只一条入口」判据（或退出版本时删） | `node pi-mailbox/bin/contract-check.mjs \| tail -1` |
| `session-guard.ts` 800 行单函数 | `pi-session-integrity/extensions/session-guard.ts:31-151,590-790`（`wc -l`=800） | P2 | 抽 `src/core-loader.mjs`（31-151）+ `src/commands.mjs`（590-790），入口只装配；导出/命令名不变 | `wc -l < pi-session-integrity/extensions/session-guard.ts` <400 且 `npm test -w pi-session-integrity` 34/34 |
| 覆盖缺口：`/auto on\|off`、`drainInbox .bad`、claim 竞态、rearm `new\|fork` | `pi-auto/test/pi-auto.test.mjs:428`；`pi-mailbox/src/delivery.ts:199-206`；`pi-session-integrity/src/owner.mjs:83`；`pi-auto/src/units/session/start.ts:28` | P2 | 各补 1 例（表驱动即可） | `npm test -w pi-auto && npm test -w pi-mailbox && npm test -w pi-session-integrity` |
| hub 自扫 sessions 目录/解析 jsonl 头，si 已导出同类面 | `~/pi-hub-suite/pi-hub/src/session-owner.mjs:221-232`、`src/sessions-index.mjs:27-39` vs `pi-session-integrity/src/inspect.mjs:113-120`（`listSessionFiles` 已导出 `core.mjs:82`） | P2 | 定位用 `core.listSessionFiles`/`canonicalSessionPath`，解析头留 hub（它是 UI 需求） | `rg -n 'canonicalSessionPath' ~/pi-hub-suite/pi-hub/src/session-owner.mjs` 无本地副本 |

## 建议动作
- P1（先做，一行级）：`~/pi-hub-suite/pi-hub/src/session-owner.mjs` 的 `mailboxRoot()` 加 `~` 展开；若采纳依赖方案，则 `import { writeMessage } from "pi-mailbox/contract"` 并在 `package.json` 加 `"pi-mailbox": "^0.6.2"`，同时给投递件写 `expiresAt`。验收：上面 P1 那条命令输出 `$HOME/mbox`；`cd ~/pi-hub-suite/pi-hub && node test/owner-attach.mjs | tail -1` 仍 `OK`。
- P2 批一（口径先可信）：gate kit lane 补原子写 `notgrep`；registry 补 mailbox 副本说明。验收：`bash .pi/plans/plugin-audit-20261208/gate.sh --lane kit --fast; echo rc=$?` rc=0，且把 `pi-auto/src/units/bg/store.ts:55` 改回 `writeFileSync` 直写后该门 rc=1（阴性控制）。
- P2 批二（去重复实现）：pi-auto timer/bg 两处 → `kit.writeJsonAtomic` + `kit.pidAlive`。验收：`npm test -w pi-auto` 61/61 且 `rg -n 'renameSync|process\.kill\(pid, 0\)' pi-auto/src | wc -l` = 0。
- P2 批三（行为一致）：`/auto on` 补 `wakeIdleNow`；si owner `v` 校验；`session-guard.ts` 拆分。验收：`npm test -w pi-auto && npm test -w pi-session-integrity` 全绿 + `wc -l < pi-session-integrity/extensions/session-guard.ts` <400。
- P2 批四（覆盖）：4 条缺分支各补 1 例。验收：`for p in pi-auto pi-mailbox pi-session-integrity; do npm test -w $p | tail -3; done` 全 0 fail。
- 不要做：把 `pi-mailbox` 的 `pidAlive` 也并进 kit（它的契约出口被外部仓直接 `import`，加依赖会让 `node_modules` 下的裸 .mjs 解析失败，见 `pi-mailbox/src/presence.mjs:10-14` 的既有理由）；把 mailbox presence 与 si owner 合成一个 liveness 服务（第 6 轮 §3.5 复核仍成立：判据不同、现在的关系是文档化重叠）。
- 不要删 `pi-reload-queue`：内置 `/reload` 仍在扩展命令分发之前硬编码（`dist/modes/interactive/interactive-mode.js:2836`），dist 里无任何 `reload queued` 字样 ⇒ 忙时丢弃的宿主缺口仍在。

## 未核实
- hub 的 attach 端到端（真起 pi 子进程 → 写 `inbox/<pid>` → pi-mailbox 4s 内注入）未跑：会起进程并写 `~/.pi/agent/mailbox`（本轮只读）。P1 的两条漂移是静态比对结论，未做运行时对拍。
- `pi-mailbox` 51 例中 1 例 skip（缺兄弟仓写方模块，`test/contract.test.mjs:136-138`），该对拍本机未生效；其余 50 例绿。
- pi-auto 状态文件无版本字段的**真实升级风险**未核：只读了 `rehydrateState` 的身份闸（`src/kit/state.ts:74-97`），没构造旧版（缺 `procStart`/缺 `idleDueAt`）文件跑回灌。
- `pi-plugin-kit.pidAlive` 与 pi-auto 本地 `processAlive` 在 `EPERM` 语义上的差异（kit 读不到 `/proc` 即判死）是本机推断，未在别的用户进程上实测。
