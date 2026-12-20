# lane r —— 独立复核报告（next-round-20261220）

- 复核者：产出方之外的 reviewer（只读复核；只写本文件）
- 日期：2026-12-20｜复核基线：工作树 `d013525` + 本轮未提交改动（`git status --porcelain -uall` 56 行，全部在 `expected-paths.txt` 内）
- 复核方式：亲自重跑 gate 全 lane、G5/contract/typecheck/verify、两包拆分逐名等价与测试、逐条核对 u 报告与 k/b/m 三份 CONSULT 的 `file:line`/读数。未采信任何自报读数。

verdict = PASS-WITH-NOTES

（复核中曾发现两处同根因**门禁脚本**缺陷：`b1-consult.sh:5` 与 `r1-review.sh:5` 的 `D=` 未 `export`，导致 `gate.sh --lane b` / `--lane r` 首次实跑 rc=1；父会话已修复（仅改为 `export D=...`，未动产品源码），修后逐 lane 重跑全部 rc=0。剩余 4 条为 P2 报告/注释级，不阻塞。）

## 1. 门禁实测（逐条亲自复跑）

| 命令 | rc | SUMMARY 原文 | 备注 |
|---|---|---|---|
| `bash .pi/plans/next-round-20261220/gate.sh --lane p` | 0 | `SUMMARY pass=1 fail=0 skip=0` | `PASS p taskboard split` |
| `bash .pi/plans/next-round-20261220/gate.sh --lane q` | 0 | `SUMMARY pass=1 fail=0 skip=0` | `PASS q peer-agent split` |
| `bash .pi/plans/next-round-20261220/gate.sh --lane u` | 0 | `SUMMARY pass=1 fail=0 skip=0` | `PASS u1 unify-sink` |
| `bash .pi/plans/next-round-20261220/gate.sh --lane k` | 0 | `SUMMARY pass=1 fail=0 skip=0` | `PASS k1 keepalive consult` |
| `bash .pi/plans/next-round-20261220/gate.sh --lane b`（首次实跑） | 1→**0**（父修复后重跑） | 首次 `SUMMARY pass=0 fail=1 skip=0`；修后 `SUMMARY pass=1 fail=0 skip=0` | 首次 `FAIL b1 boot-lobcorp consult`（6 项子检查全 FAIL，见 P1-1）；修后 `PASS b1 boot-lobcorp consult` |
| `bash .pi/plans/next-round-20261220/gate.sh --lane m` | 0 | `SUMMARY pass=1 fail=0 skip=0` | `PASS m1 mailbox-wake consult` |
| `bash .pi/plans/next-round-20261220/gate.sh --lane r`（首次实跑） | 1→**0**（父修复后重跑） | 首次 `SUMMARY pass=0 fail=1 skip=0`；修后 `SUMMARY pass=1 fail=0 skip=0` | 首次 `FAIL r1 reviewer gate`（4 项子检查全 FAIL，见 P1-2）；修后 `PASS r1 reviewer gate` |
| `bash .pi/plans/next-round-20261220/legs/u2-negative.sh` | 0 | 无 SUMMARY（脚本自带 PASS/FAIL 行） | `PASS g5-repo`、`PASS g5-negative-rc`、15 条 `hit:*` 全 PASS（6 项能力阴性控制均命中） |

> 父会话修复 b1/r1 的 `export D` 后，本 reviewer 逐 lane 重跑 p/q/u/k/b/m/r：每条均 `PASS`、`SUMMARY pass=1 fail=0 skip=0`、rc=0。

### 仓库级门禁（亲自复跑）

- `node tools/boundary-gates.mjs g5` → `G5 capabilities=27 violations=0 root=/home/xuqianhui/pi-plugins`（rc=0）
- `node tests/contracts/contract-check.mjs | tail -2` → `SUMMARY pass=34 fail=0`
- `npm run typecheck` → rc=0（`tsc --noEmit -p tsconfig.json` 无错误）
- `bash tools/verify.sh`（fast，14 腿）→ rc=0，`SUMMARY pass=14 skip=0 fail=0 mode=fast`；其中 G1/G2/G4/G5、contract、release-face、install-surface(+selftest)、prepublish-scan、docs-gate、registration-matrix、catalog、portability、typecheck 全 PASS。

## 2. 包测试实测数字（逐包亲跑）

| 包 | 命令 | tests | pass | fail |
|---|---|---|---|---|
| pi-taskboard | `npm --prefix pi-taskboard test` | 124 | 124 | 0 |
| pi-peer-agent | `npm --prefix pi-peer-agent test` | 62 | 62 | 0 |
| pi-plugin-kit | `npm test -w pi-plugin-kit` | 75 | 75 | 0 |
| pi-auto-core | `npm test -w pi-auto-core` | 12 | 12 | 0 |
| pi-auto-timer | `npm test -w pi-auto-timer` | 27 | 27 | 0 |
| pi-auto-bg | `npm test -w pi-auto-bg` | 18 | 18 | 0 |
| pi-auto-boot | `npm test -w pi-auto-boot` | 20 | 20 | 0 |
| pi-auto | `npm test -w pi-auto` | 141 | 141 | 0 |
| pi-session-registry | `npm test -w pi-session-registry` | 26 | 26 | 0 |
| pi-mailbox | `npm test -w pi-mailbox` | 148 | 148 | 0 |
| pi-file-write-guard | `npm test -w pi-file-write-guard` | 73 | 73 | 0 |

与 `evidence/unify-report.md` §2 列出的每个数字逐一吻合；两包拆分未改 `test/`（`git diff --stat -- pi-taskboard/test pi-peer-agent/test` 为空），用例数只增不减（未减）。

## 3. 拆分核对（亲自检查，不采信自报）

### s1 / lane p：`pi-taskboard/src/core/tasks-write.mjs`

- barrel 行数 **8**（≤120）；无 `export *`（`grep -nE '^\s*export\s+\*'` 无命中）。
- 导出 **14 名逐名等价**：`blockTask,cancelTask,claimTask,completeTask,createTask,depTask,failTask,heartbeatTask,progressTask,promoteTask,releaseTask,reopenTask,rotateTasks,updateTask`（node ESM 实测 `Object.keys` 排序比对一致）。
- 子模块存在且 ≥2：`claim/create/deps/finish/lifecycle/meta/progress.mjs` 共 **7** 个（212/185/54/169/144/167/67 行）。
- “只搬不改语义”验证：把 `git show HEAD:pi-taskboard/src/core/tasks-write.mjs` 的非注释/非 import 代码行与 7 个子模块并集比对，仅 1 行缺失且是 import 续行 `} from "./state.mjs";` ⇒ 原实现体逐行保留。

### s2 / lane q：`pi-peer-agent/src/spawn.mjs`

- barrel 行数 **19**（≤120）；无 `export *`。
- 导出 **5 名逐名等价**：`listSpawned,notifyPeers,resolveAllowFile,spawn,transports`。
- 子模块：`allow/facts/listing/notify/orchestrate/transports.mjs` 共 **6** 个（14/97/33/39/255/40 行）。
- 只搬不改语义：同法比对 HEAD 原文，缺失的 13 行全部是 import 续行/`function gatherFacts` 声明行（子模块里为 `export function gatherFacts`），实现体逐行保留；副作用仍在最后一步（`orchestrate.mjs` 顺序与 HEAD 一致）。

## 4. lane u 报告抽核（`evidence/unify-report.md`）

6 项下沉声明的 `file:line` 逐条在当前工作树核对全部命中，且与 diff 语义一致：

- U1 `pi-plugin-kit/src/paths.mjs:112` `fileMtimeMs`；消费方 `pi-session-registry/src/registry.mjs:439`、`pi-mailbox/src/gc.ts:90,93,97,123`（均 `?? Date.now()` 保持“读不到按现在算”）、`pi-file-write-guard/src/config.ts:9,201`。✔
- U2 `pi-auto-core/src/paths.mjs:115` `auditLegacyOnce`；`pi-auto-timer/src/store.ts:192,206`、`pi-auto-bg/src/store.ts:166`。键含 `pid:kind`，timer 两个 kind（`timers-foreign-process-retired`/`timer-legacy-retired`）与 bg `bg-legacy-retired` 不相交。✔
- U3 `pi-auto-core/src/waiting.mjs:46` `isOwnWaitingEntry`；`contract.mjs:198,206`、`timer/store.ts:68`、`bg/store.ts:145` 薄委托。✔（旧 timer 无 Boolean 守卫的空串边界收敛已在报告 §4 主动登记）
- U4 `pi-auto-core/src/paths.mjs:41` `autoRoot(opts)`；`contract.mjs`/`waiting.mjs:22` 薄委托。✔
- U5 `pi-auto-core/src/state.mjs:87` `createSessionScope`；`timer/extensions/pi-auto-timer.ts:34`、`bg/extensions/pi-auto-bg.ts:33`；旧内联实现逐字搬移。✔
- U6 `pi-auto-core/src/ports.mjs:38` `createSharedWake`；`boot:33`、`timer:35`、`bg:34`。✔

其它核对：`tools/boundary-gates.mjs:734-802` 新增 6 条能力（`file-mtime`/`audit-once`/`waiting-owner`/`auto-root`/`session-scope`/`shared-wake`），`capabilities=21→27`（实测 `capabilities=27 violations=0`）；`docs/capabilities.md` 与 `docs/ownership.md` 的变更与报告描述一致（`AUTO_API_VERSION=3` 与源码 `contract.mjs:34` 一致）；u2 阴性控制 15 条命中全 PASS、正常仓 `violations=0`；`pi-auto-core/test/core.test.mjs` 新增 5 例（实测 tests 7→12）且含空串阴性控制。未下沉 7 项均给出可核对理由与锚点。`no-version-bump`、`no-export-star` 实测通过。

## 5. 三份 CONSULT 抽核

三份文件均同时给出 **plugin 侧与 hub 侧职责** 及 **待拍问题**（keepalive Q1–Q8、boot Q1–Q8、mailbox Q1–Q12），锚点均为真实存在的文件与命令读数（逐项抽核 hub `/home/xuqianhui/pi-hub/pi-hub-server` 与 plugin 两侧）：

- `CONSULT-keepalive.md`：plugin 锚点 `pi-taskboard/src/mailbox.mjs:128-142,188-194`（确认未带 `--queue-if-offline`）、`pi-taskboard/src/core/tx.mjs:10-27`、`pi-auto-lease/src/lease.ts:20,54-78`、`extensions/pi-auto-lease.ts:29-36,40-52`、`provider.ts:219-233,397-412`、`providers/hub.ts:62-64,140,166-177`、`pi-peer-agent/src/transports/hub.mjs:186-190` 均命中；hub 锚点 `src/auto-status.mjs:29,91-144,151-167,188-198`、`src/config.mjs:47,53,66,72`（稿内简写 `config.mjs`，实为 `src/config.mjs`）、`src/registry.mjs:124-132,158-165,188-199`、`src/handoff.mjs:24,31-36,149,207-211`、`src/server.mjs:1112-1130,2882,3078-3125,3375-3415` 实测内容相符。运行态 sqlite 读数复验成立：`notify_outbox` 0 行；`notify.expired=1 / failed=16 / queued=1 / sent=102`。hub `package.json:44` pin `pi-mailbox 0.12.3` 属实。
- `CONSULT-boot-lobcorp.md`：`~/.config/pi-hub/boot-sessions.json` 7 条全 `enabled:false`、`limits.kickoffsPerDay=5`（:4）、lobcorp `every:"*/30 * * * *"` 条目 :17-24 全命中；`boot-list.txt:2 @at 2026-12-20T09:00` 命中；`~/.config/pi-hub/settings.json maxLive=30` 命中；`pi-taskboard/src/boot/decide.mjs:81 skip("live")` 命中；`docs/ownership.md:97` boot 判定归 taskboard 命中；hub `POST /v1/sessions`（`server.mjs:3078`）与 `GET /v1/sessions`（`:2882`）锚点命中。
- `CONSULT-mailbox-wake.md`：`bin/mailbox-send:746-755`（离线默认 `EXIT.precondition=3`）、`:618-646 queueOffline`、`:578-616 spawnOnMiss`、`pi-mailbox/index.ts:177-186,251-261`、`src/delivery/pending.ts:33-96,99-141`、`pi-taskboard/src/pump.mjs:463-476`、`pi-peer-agent/src/policy.mjs:102-112`、`env.mjs:12-24`、`pi-source-gate/index.mjs:24,92-96`、`docs/contract-mailbox.md:371` 均命中；hub `server.mjs:1112-1135,3078-3125,3375-3415`、`registry.mjs:266-283,306-333`、`session-token.mjs:10-18`、`docs/PROTOCOL.md:172`（lease 绝不 spawn）、`session-state.mjs:40-55`、`pi-hub/.pi/plans/plugin-state-sync-r2/DECISIONS.md` 与 `hub-auto-liveness-r1` 真实存在；hub 0.69.0 运行读数口径与 `evidence/mailbox-wake-audit.md` 一致。**未发现编造读数。**

> 运行态读数具有时变性：复核时 `~/.pi/agent/state/auto/waiting/1272361.json` 已存在（mtime 12:31，晚于 k 的 12:16–12:22 采样，内含 taskboard waiting 条目），与 k 报告“采样时无 waiting 样本”不矛盾；供父会话知悉，不作为 finding。

## 6. 写面与越界核对

- `git status --porcelain -uall` 共 **56 行**（23 个 ` M` + 33 个 `??`，含本报告）。逐行对照 `expected-paths.txt`：**56/56 全部在允许写面内，无越界**。
- `git diff --stat`：23 files changed, 360 insertions(+), 1524 deletions(-)（新增子模块未计入 diffstat，属 untracked）。
- 无 `pi-hub/**` 改动：plugin 仓无该路径；独立 hub 仓 `git -C /home/xuqianhui/pi-hub status --porcelain` 无任何 tracked 修改（仅既有无关 untracked 计划目录）。
- 无版本 bump（`git diff -U0 -- '*/package.json'` 无 `"version"` 行）；无 CHANGELOG 改动；`src` 无 `export *`。
- s1/q/u 关键 diff 语义复核：s1/q 为逐行搬移（见 §3）；u 均为薄委托/单实现收敛，`fileMtimeMs` 的 `undefined` 语义在三个消费方保留各自兜底；`createSessionScope`/`createSharedWake`/`autoRoot`/`waitingRoot` 与旧内联式等价；未发现可疑行为变化。

## 7. findings

### Fixed（父会话修复，本 reviewer 只记录不改文件）

- **P1-1（已修）lane b 门禁脚本漏 `export D`，`gate.sh --lane b` 首次 rc=1**
  - 位置：`.pi/plans/next-round-20261220/legs/b1-consult.sh:5`（原 `D=".pi/plans/next-round-20261220"` 未 `export`；`k1-consult.sh:5`/`m1-consult.sh:5` 当时已为 `export D=...`）。
  - 证据：`ck` 用 `bash -c "$2"` 子壳执行，`$D` 为空 ⇒ 首次 6 项子检查全 `grep: /CONSULT-boot-lobcorp.md: 没有那个文件或目录` / `FAIL audit-file`；首次实测 `FAIL b1 boot-lobcorp consult / SUMMARY pass=0 fail=1 skip=0 / rc=1`。
  - 复现命令：`bash .pi/plans/next-round-20261220/gate.sh --lane b`。
  - 修复：父会话已改为 `export D=".pi/plans/next-round-20261220"`。修后本 reviewer 重跑实测 `PASS b1 boot-lobcorp consult / SUMMARY pass=1 fail=0 skip=0 / rc=0`。

- **P1-2（已修）lane r 门禁脚本同样漏 `export D`，`gate.sh --lane r` 首次 rc=1**
  - 位置：`.pi/plans/next-round-20261220/legs/r1-review.sh:5`（同根因）。
  - 证据：报告已落盘且含 verdict / gate-readings / 三份 CONSULT 文件名，但首次 4 项子检查均报 `grep: /evidence/reviewer-report.md: 没有那个文件或目录`；首次实测 `FAIL r1 reviewer gate / SUMMARY pass=0 fail=1 skip=0 / rc=1`。
  - 复现命令：`bash .pi/plans/next-round-20261220/gate.sh --lane r`。
  - 修复：父会话已改为 `export D=...`（reviewer 只读边界内未改）。修后本 reviewer 重跑实测 `PASS r1 reviewer gate / SUMMARY pass=1 fail=0 skip=0 / rc=0`；随后逐 lane 重跑 p/q/u/k/b/m/r 均 rc=0（每条 `SUMMARY pass=1 fail=0 skip=0`）。

### P2（报告级，不阻塞但建议收口）

- **P2-1 `CONSULT-keepalive.md:5` 证据路径写成 `~/.pi/plans/...`（不存在）**。实际在仓库 `.pi/plans/next-round-20261220/evidence/keepalive-audit.md`；仅此一处，其余两份 CONSULT 用相对路径正确。（同文件 hub 锚点多处写 `config.mjs`/`auto-status.mjs` 省略 `src/` 前缀，读者需自行定位；实际文件在 `src/`。）
- **P2-2 `evidence/keepalive-audit.md` / `CONSULT-keepalive.md` 中 pi-auto-core 的 `file:line` 因 lane u 并发改动发生行漂移**（不是编造：在 HEAD `d013525` 均成立，复核已按 HEAD 原文逐条验证）。例：`contract.mjs:26`（现 34 `AUTO_API_VERSION`）、`contract.mjs:226-256`（现 waiting 段约 218-246）、`waiting.mjs:29-31`（现 27-29）、`:57-72`（现 68-85）、`:103-113`（现 114-126）、`ports.mjs:86-102`（现因 `createSharedWake` 插入 10 行而整体后移至约 96-112）。建议在审计稿标注 `BASE d013525` 或重算行号；其余 lane 文件锚点当前仍准确。
- **P2-3 `CONSULT-boot-lobcorp.md:14` 版本表述“hub 0.63.2 已删 boot 调度”易被 hub 侧误读为当前版本**。实际 hub 源码/运行态为 0.69.0；0.63.2 是 `boot-slim-b4` 删除 boot 调度的发版版本（`pi-hub/.pi/plans/boot-slim-b4/RELEASE.md` 证实）。建议改为“hub 自 0.63.2（boot-slim-b4）起已删 boot 调度（当前 0.69.0）”。
- **P2-4 小文档漂移**：`pi-plugin-kit/index.mjs:12` 注释仍写“重导出 40 个导出名”，实测现为 41（本轮新增 `fileMtimeMs`）。另 k 报告 U5 指出的 `docs/ownership.md:85` 仍写 `AUTO_API_VERSION=2`（lane u 未改该行；`README.md:76,78,98` 亦不在本轮写面），留待父会话/下轮收口。
- **备注（非缺陷，已披露）**：`isOwnTimer` 经 `isOwnWaitingEntry` 收敛后对「空串 sessionId 互等」不再命中；u 报告 §4 主动登记、实调用点 sessionId 恒非空、并有阴性单测覆盖。建议维持收敛后的写法。

## 8. 复核结论

- **verdict = PASS-WITH-NOTES**（P1-1/P1-2 门禁脚本 `export D` 缺陷已由父会话修复；修后逐 lane 重跑 p/q/u/k/b/m/r 均 rc=0、`SUMMARY pass=1 fail=0 skip=0`，`u2-negative.sh` rc=0）。
- 七条 lane 门禁 + `u2-negative.sh` + G5(27/0) + contract(pass=34 fail=0) + typecheck(rc=0) + `verify.sh`(14/0/0) + 11 个包测试数字全部通过且与自报一致；拆分 14/5 导出逐名等价、只搬不改语义；写面 56/56 无越界；三份 CONSULT 无编造读数。
- 剩余 4 条 P2 为报告路径/行漂移/版本措辞/注释漂移，均不阻塞。
