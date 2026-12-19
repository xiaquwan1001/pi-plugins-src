# audit-fixes-20261219 独立复核报告（reviewer）

复核时间：2026-12-19｜复核对象：lane A/B/C/D 实际改动、gate.sh/legs、S 写面
复核约束：只写了本文件；其余仅运行只读命令、测试与 `/tmp` 临时探针；未改仓库其他文件，未 commit/checkout/reset。

## 0 结论

**verdict：PASS-WITH-NOTES**

- 功能修复 A/B/C/D 全部核实：A 的 `homeDir`/`sha256Hex` 收敛、B 的 mailbox 开关/selfCheck/quiet/browserfetch、C 的 provider 机检/文档/G5 扩面、D 的三个大文件拆分（导出面差异 = 0、入口行数均 < 650）均按判据落地，行为保持有证据。
- 关键数字：gate 最终 **`SUMMARY pass=5 fail=0 skip=0`（rc=0）**；gateplan **`SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0`（rc=0）**；13 个包测试合计 tests=1095 / pass=1089 / fail=0 / skip=6；registration matrix `rows=109 packages=24` 且阴/阳性控制均按预期翻红/翻绿；G5 `violations=0` 且新 pattern 阳性必红/阴性不误伤；contract-check `pass=34 fail=0`；typecheck rc=0。
- 未发现 P0。遗留 1 条 P1（out-of-surface：新依赖 `pi-session-inject` 未同步 `package-lock.json` / `catalog.json requires`，二者在 baseline-dirty 内，本批禁止触碰，需父会话协调）与若干 P2（文档行号/写方描述漂移、leg 判据宽松、新开关缺专属单测）。

## 1 复核动作表（全部实测，不采信自报）

| # | 动作 | 实测结果 |
|---|---|---|
| 1 | `bash .pi/plans/audit-fixes-20261219/gate.sh` | 5 腿全 PASS：`SUMMARY pass=5 fail=0 skip=0`，rc=0 |
| 2 | `gate.sh --lane a` | `PASS A1 shared: homeDir/sha256Hex 收敛`，`SUMMARY pass=1 fail=0 skip=0`，rc=0 |
| 3 | `gate.sh --lane b` | `PASS B1 runtime: mailbox/开关/contract/browserfetch 修复`，`SUMMARY pass=1 fail=0 skip=0`，rc=0 |
| 4 | `gate.sh --lane c` | `PASS C1 docs: provider 机检/ownership/registry stale`，`SUMMARY pass=1 fail=0 skip=0`，rc=0 |
| 5 | `gate.sh --lane d` | `PASS D1 split: 三个大文件模块拆分`，`SUMMARY pass=1 fail=0 skip=0`，rc=0 |
| 6 | `gate.sh --lane s` | `PASS S1 surface: 写面与基线脏文件隔离`，`SUMMARY pass=1 fail=0 skip=0`，rc=0 |
| 7 | `gateplan check .pi/plans/audit-fixes-20261219` | `SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0`，rc=0 |
| 8 | 13 个包独立 `npm test -w <pkg>` | 全部 rc=0；逐包数字见 §3 |
| 9 | `node scripts/check-registration-matrix.mjs --check` | `PASS registration-matrix rows=109 packages=24 no-surface=4(...) dup-keys=0 warn=0`，`SUMMARY pass=1 fail=0 skip=0 rows=109 packages=24`，rc=0 |
| 10 | matrix 阴性控制（`/tmp/neg` 副本/软链树，未改仓内文件）：TSV 删 `pi.auto.runtime.v1` provider 行 | `FAIL extra pi-auto-core provider pi.auto.runtime.v1 ... drift=1`，rc=1 |
| 11 | matrix 阴性控制 2：`/tmp/neg` 副本把 `pi-plugin-kit/src/dispatch.mjs:32` 的 `??=` 改成 `||`（去写槽） | `FAIL missing pi-plugin-kit provider pi.settleDispatch.v1 ... drift=2`，rc=1；恢复副本后控制组 rc=0 |
| 12 | `node tools/boundary-gates.mjs g5` | `G5 capabilities=21 violations=0 root=/home/xuqianhui/pi-plugins`，rc=0 |
| 13 | G5 新 pattern 判别力（`--root /tmp/g5pos|/tmp/g5neg`） | 非 owner 内联 `createHash("sha256")`：`violations=1` rc=1；只有 `createHash("sha1")`：`violations=0` rc=0 |
| 14 | `node tests/contracts/contract-check.mjs` | `SUMMARY pass=34 fail=0`，rc=0（含 C20/C27/C28/C16 默认值断言） |
| 15 | `npm run typecheck`（根）与 `npm run typecheck -w pi-session-registry` | 均 rc=0 |
| 16 | 独立 node 对拍 hash（旧 `createHash("sha256")` vs kit `sha256Hex`） | `""`/`"hello"`/`"多字节🙂中文"`：slice(0,12)、slice(0,16)、全 hex 均相等；Buffer 输入也相等 |
| 17 | mailbox 开关行为探针（/tmp 子进程，真宿桩） | default：`intervals=1 sent=1 remaining=[]`；`PI_MAILBOX_INJECT=off`：`intervals=0 sent=0 remaining=["100-a.json"]`；`PI_MAILBOX_POLL_MS=0`：`intervals=0 sent=1 remaining=[]`；`PI_RUNTIME_QUIET=1`：`intervals=0 sent=0 remaining=["100-a.json"]` |
| 18 | guard quiet/off 探针（stub `setInterval` 计数） | default `intervals=1`；`PI_RUNTIME_QUIET=1` `intervals=0`；`PI_SESSION_INTEGRITY_OFF=off` `intervals=0` |
| 19 | browserfetch 清理探针（假 HOME + 假 firefox） | BEFORE：`browserfetch-custom browserfetch-new browserfetch-old keepold`；AFTER：`browserfetch-custom browserfetch-new keepold`（>24h 的 `browserfetch-old` 被删，自定义 profile、新 profile、非前缀目录保留） |
| 20 | 边界：`git status --porcelain` 与 baseline-dirty 对比 | 基线 76 条全部仍在（无丢改动）；新增改动见 §4 |

## 2 A/B/C/D 逐项核验

### A｜依赖库共享收敛

| 项 | 结果 | 证据 |
|---|---|---|
| kit 导出 `homeDir` | ✅ | `pi-plugin-kit/src/paths.mjs:25` `export function homeDir`；`pi-plugin-kit/index.mjs:14` 列名重导出；README 已写；`pi-plugin-kit/test/primitives.test.mjs:20-28` 新单测 |
| 3 消费方改 import | ✅ | `pi-wechat-gateway/src/config.ts:4,90`；`pi-hub-client/index.mjs:26,44`；`pi-auto/src/units/session/boot-done.ts:23,131`；三处均删本地 `os.homedir()`/`homedir()` 与 os import，行为默认值一致（env.HOME trim 非空优先，否则 os.homedir()） |
| 7 处 `createHash("sha256")` 消失 | ✅ | 逐文件 grep：`pi-agent-handoff/src/brief.ts:116`、`pi-auto/src/units/boot/index.ts:175`、`pi-auto/src/units/session/boot-done.ts:61`、`pi-file-write-guard/src/readstate.ts:55`、`pi-mailbox/src/delivery/plan.ts:178`、`pi-peer-agent/src/state.mjs:189`、`pi-session-integrity/src/paths.mjs:88` 均为 `sha256Hex(...)`；7 文件内 `createHash` 残留 = 0 |
| 输出长度/切片同原 | ✅ | 独立 node 对拍 3 组样本 slice(0,12)/slice(0,16)/full hex 全相等；切片位点：12/12/8/full/12/16/32，与原逐个一致（`git diff` 逐条比对） |
| 全仓 `createHash("sha256")` 残留 | ✅/可接受 | 仅剩 kit owner `pi-plugin-kit/src/helpers.mjs:52`、测试夹具（`pi-mailbox/test/*`、`pi-auto/test/next-marker.test.mjs`）与 `scripts/check-portability.mjs`（非 workspace，G5 不扫）；`tools/boundary-gates.mjs:665` 为 pattern 自身 |
| 边缘行为 | 说明 | `pi-wechat-gateway/src/config.ts:90` 由固定 `os.homedir()` 改为 `homeDir()`（`HOME` env 非空时优先）；默认进程两者相同，自定义 HOME 时属口径修正，但该包 README/CHANGELOG 在 baseline-dirty 内无法同步说明（见 P2-4） |

### B｜mailbox/运行时开关/selfCheck/browserfetch

| 项 | 结果 | 证据 |
|---|---|---|
| `PI_MAILBOX_INJECT` 默认不变 + off 短路 | ✅ | `pi-mailbox/index.ts:100-104` 解析（默认开）；`:174` `if (!mailboxInjectEnabled()) return 0` 在读 inbox 之前；`:238-239` 不装 timer。探针：default sent=1，off sent=0 且 inbox 件原样保留 |
| `PI_MAILBOX_POLL_MS` 默认 4000 + 0 停轮询 | ✅ | `pi-mailbox/index.ts:112-116`（默认 4000，非法回落）；`:240-249` `pollMs > 0` 才 `setInterval`；探针 poll-0 intervals=0、sent=1 |
| `PI_RUNTIME_QUIET` 总静默 | ✅ | `pi-mailbox/index.ts:106-109,238,251` 不装 timer 且不自动 drain；探针 quiet intervals=0、sent=0、件保留；显式 `/mailbox` 命令不受影响 |
| `selfCheckMailbox` 还直读 presence 原始文件？ | ✅ 已收敛 | `pi-mailbox/src/contract.mjs:25` 改 import registry/lib；`:138` 仅用 `registryPresenceDir(root)` 枚举文件名，`:151` 用 `readPresence(pid, root)` 解析；不再 `fs.readFileSync(path.join(root,"presence",...))`；`presence.mjs` 纯转出同源 |
| `PI_SESSION_INTEGRITY_OFF` / quiet 短路 | ✅ | `pi-session-integrity/src/paths.mjs:39` `enabled()` 默认 on、`off` 关；`guard.mjs:46` QUIET，`:391` `if (QUIET || !sessionFile || !core.enabled() || BEAT_MS <= 0) return;`；探针 default=1 / quiet=0 / off=0 |
| `PI_SESSION_REGISTRY_OFF` / quiet 短路（lane C，附带） | ✅ | `pi-session-registry/extensions/pi-session-registry.ts:70-77`、`:218-237`；默认行为不变（`pollingDisabled=false`）；`README` 已登记 |
| browserfetch 旧 profile 清理 | ✅ | `web-search/bin/browserfetch.mjs:61-80` 只读 `BASE_DIR`，`:71` 限 `isDirectory && name.startsWith("browserfetch-")`，`:73` 跳过 `PI_FIREFOX_PROFILE` 精确路径，`:75` mtime > 24h 才删，`:178` 每次 launch 先 prune；探针只删 `browserfetch-old`，保留 `browserfetch-custom`/`browserfetch-new`/`keepold` |
| 默认行为回归 | ✅ | pi-mailbox 145/145、pi-session-integrity 72/72、web-search 50/50 全绿；contract-check C27/C20 通过 |

说明：`PI_MAILBOX_INJECT` / `POLL_MS` / `QUIET` / `PI_RUNTIME_QUIET` 在 mailbox/registry/integrity 三处各自读各自 env，口径一致；三处新开关无专属单测（expected-paths 未含测试文件），本次以 reviewer 运行时探针补证（见 P2-3）。

### C｜provider 机检、ownership 文档、G5、registry stale

| 项 | 结果 | 证据 |
|---|---|---|
| matrix 能检出 4 个 provider | ✅ | `scripts/check-registration-matrix.mjs:187-199` 任意变量名 `Symbol.for` + `[var] =`/`??=` 写槽；`:244` 使用；`--check` 通过且 TSV provider 行 = 4：`registration.tsv:23`（pi.handoff.provider）、`:80`（pi.auto.runtime.v1）、`:100`（pi.settleDispatch.v1）、`:108`（pi.session.spawn.provider） |
| 阴性控制（少一行/去写槽） | ✅ | `/tmp/neg` 删 `pi.auto.runtime.v1` 行 ⇒ `FAIL extra ... drift=1` rc=1；副本去写槽 ⇒ `FAIL extra pi-plugin-kit none` + `FAIL missing pi.settleDispatch.v1` rc=1；恢复后 PASS rc=0（仓内文件未动） |
| registration.tsv 改动辨析 | ✅ | 语义 diff（去行号）仅 4 项：+2 新 provider 行（pi-auto-core/pi-plugin-kit）、pi-peer-agent provider 路径 `spawn-api.mjs → api-contract.mjs`、以及移除 pi-taskboard `event session_start`（对应 baseline-dirty `pi-taskboard/extensions/pi-taskboard.ts:385` 注释「不再注册 session_start」的并发源改动）；其余全是行号同步，不存在丢改动 |
| ownership.md 写方/MCP/config/runtime 与代码一致 | ✅（有 stale 锚点，见 P2-1/2） | MCP 现状与 `~/.pi/agent/mcp.json` 实测一致（只启用 wechat 3 工具、coolapk 禁用；web-search/mcp-server.mjs:47-49 与扩展同名 3 工具）；`pi.auto.runtime.v1` = `pi-auto-core/src/ports.mjs:9,13`、`pi.settleDispatch.v1` = `pi-plugin-kit/src/dispatch.mjs:21,32` 行号准确；`core-loader.mjs:80` runtime 写面准确；config 读取面实际已在 `pi-project-rules/src/config.mjs:16`（lane D 拆走，文档仍写 engine.mjs:102） |
| G5 绿 + 新 pattern 判别力 | ✅ | `tools/boundary-gates.mjs:665` 新 pattern `/\bcreateHash\s*\(\s*["'`]sha256["'`]\s*\)/`；G5 排除 `tests/contracts/contract-check.mjs` 与 `.d.mts`（`:444-445`），walk 跳过 `test` 目录，故测试夹具不误伤；`/tmp/g5pos` 阳性 violations=1 rc=1，`/tmp/g5neg`（sha1）violations=0 rc=0；仓内 g5 rc=0 |
| registry stale-context 复用 | ✅ | `pi-session-registry/extensions/pi-session-registry.ts:29` `import { isStaleContextError } from "pi-session-inject"`，`:197/:230/:241` 替换旧本地正则；node 实测 `pi-session-inject` 可解析且 `isStaleContextError(new Error("...stale after session replacement or reload")) === true`；`package.json:63` 声明 `^0.1.1`；typecheck rc=0 |
| docs/capabilities.md 一致性 | ✅（个别旧路径措辞，见 P2-1） | message-inject 行已补 registry 复用说明；sha256 行补 7 处内联收敛与 G5 扩面；hash-canonical-json 行 `engine.mjs` 仍作为 barrel 转出 `sha256/canonicalJson`（`engine.mjs:22`），表述成立 |

### D｜三个大文件拆分（导出面等价 + 行数 + 测试）

| 入口 | HEAD 导出数 | 当前导出数 | 差异 | 当前行数（HEAD） | 包测试 |
|---|---|---|---|---|---|
| `pi-taskboard/src/core/tasks.mjs` | 16 | 16 | 0（无缺无增） | 18（HEAD 988）；新 `tasks-write.mjs` 902、`tasks-query.mjs` 98 | pi-taskboard 118/118 pass |
| `pi-project-rules/src/engine.mjs` | 41 | 41 | 0（无缺无增） | 343（HEAD 730）；新 `config.mjs` 32、`snapshot.mjs` 396 | pi-project-rules 23/23 pass |
| `pi-peer-agent/src/spawn-api.mjs` | 16 | 16 | 0（无缺无增） | 21（HEAD 615）；新 `api-contract.mjs` 144、`spawn.mjs` 467 | pi-peer-agent 62/62 pass |

- 导出名集合由 node 脚本对比 `git show HEAD:<path>` 与当前入口：三条 `MISSING_FROM_CUR=[]`、`ADDED_IN_CUR=[]`。
- 依赖面无环：`engine.mjs → config/snapshot`、`snapshot → config`；`tasks.mjs → tasks-write/tasks-query`；`api-contract → spawn`（`spawn.mjs:13` 仍委托 `pi-source-gate`）；barrel 路径保持旧 import 可用。
- 行数判据：三个入口 18/343/21 均 < 650（`legs/d1-split.sh` 判据一致）；`tasks-write.mjs` 仍 902 行（见 P2-6，可接受说明）。

## 3 测试数字表（独立运行，非自报）

| 包 | tests | pass | fail | skip | rc |
|---|---:|---:|---:|---:|---:|
| pi-plugin-kit | 73 | 73 | 0 | 0 | 0 |
| pi-auto | 164 | 164 | 0 | 0 | 0 |
| pi-agent-handoff | 140 | 134 | 0 | 6 | 0 |
| pi-mailbox | 145 | 145 | 0 | 0 | 0 |
| pi-peer-agent | 62 | 62 | 0 | 0 | 0 |
| pi-session-integrity | 72 | 72 | 0 | 0 | 0 |
| pi-file-write-guard | 100 | 100 | 0 | 0 | 0 |
| pi-hub-client | 21 | 21 | 0 | 0 | 0 |
| pi-wechat-gateway | 101 | 101 | 0 | 0 | 0 |
| web-search | 50 | 50 | 0 | 0 | 0 |
| pi-taskboard | 118 | 118 | 0 | 0 | 0 |
| pi-project-rules | 23 | 23 | 0 | 0 | 0 |
| pi-session-registry | 26 | 26 | 0 | 0 | 0 |
| **合计** | **1095** | **1089** | **0** | **6** | 全部 0 |

附加：gate 内嵌 npm（各腿）全绿；contract-check 34/0；根 `tsc --noEmit` rc=0；registry typecheck rc=0。

## 4 边界核对

- 基线脏文件：`baseline-dirty.txt` 76 条在 `git status --porcelain` 中全部仍在（`comm -23` 为空），没有删除/丢失预存改动。
- 本次新增改动（`comm -13`）共 46 条（含计划目录 10 条、新拆分包文件 6 条）中，除以下 1 条外全部落在 `expected-paths.txt`：
  - `.pi/plans/handoff-interference-20261219/REPORT.md`（untracked，mtime 2026-12-19 15:38，早于本计划创建 16:33/16:47；内容为 handoff 干扰实证报告，属并发/既有计划产物，不是本批新增；`legs/s1-surface.sh` 的未跟踪检查跳过 `.pi/plans/*`）。
- `.pi/responsibility/registration.tsv` 在本批允许修改：已按上表区分「2 条新 provider 行 + 1 条 provider 路径迁移 + 1 条并发源改动同步删除」与其余行号同步，无误判。
- 未在 expected-paths 内发现本批的越界产品改动；`pi-auto/src/units/boot/index.ts`、`pi-auto/src/units/session/boot-done.ts` 等新增脏路径均在 expected-paths 内。
- 并发脏文件上的 A P0 默认开关：读取未提交 diff 确认已由并发会话修改为默认关：`pi-auto-core/src/state.mjs:66-69`（`PI_AUTO_DEFAULT_ON` 显式才开）、`pi-auto/src/policy/loop.ts:19-22`、`pi-auto/src/units/night.ts:19-23`（未设返回 null）；contract-check C16 断言「keepAlive 回默认 false（最小侵入）」通过。
- 遗留/未修项：
  - `catalog.json` 的 `pi-session-registry.requires` 仍只有 `pi-plugin-kit`（未含新依赖 `pi-session-inject`），且 summary 仍写「only depends on pi-plugin-kit」；`catalog.json` 属 baseline-dirty，本批禁止触碰。
  - `package-lock.json` 的 `packages["pi-session-registry"].dependencies` 仍只有 `pi-plugin-kit`（node 实测），而 `pi-session-registry/package.json:62-64` 已加 `pi-session-inject`；`package-lock.json` 同样 dirty。
  - `pi-session-registry/README.md` 已准确说明「库仅 kit、writer 扩展另依赖 pi-session-inject」，未见其它需同步而未同步的说明。

## 5 问题清单与建议

### P0
- 无。

### P1
- **P1-1（out-of-surface 遗留，需父会话协调）** 新依赖 `pi-session-inject` 未同步 `package-lock.json` / `pi-plugins-ecosystem/catalog.json`。
  - 证据：`pi-session-registry/package.json:62-64`；`node -e` 读 lock 的 `packages["pi-session-registry"].dependencies` 只有 `pi-plugin-kit`；`pi-plugins-ecosystem/catalog.json:231-233` `requires` 只有 `pi-plugin-kit`。
  - 影响：干净检出跑 `npm ci` 可能因 lock 与 package.json 不一致报错；catalog 需求图缺边。
  - 最小建议：由拥有 `package-lock.json`/`catalog.json` 写面的会话或后续批次同步（本批 plan 明令禁止触碰这两个 baseline-dirty 文件，故不作为本批 FAIL）。

### P2
- **P2-1（文档行号锚点漂移）** `docs/ownership.md` 多处 `file:line` 已与当前代码不一致，部分是 lane B/C/D 自身改动造成：
  - `docs/ownership.md:34` 写 `pi-mailbox/index.ts:235`（实际 `pi-mailbox/index.ts:266`）、`pi-session-registry/extensions/pi-session-registry.ts:251`（实际 `:269`）、`guard.mjs:556`（实际 `:524`）、`reload-queue.ts:261`（实际 `:249`）、`peer-agent.ts:313`（实际 `:304`；其中 reload/peer 属 concurrent 脏文件）。
  - `docs/ownership.md:35` 写 `pi-peer-agent/src/spawn-api.mjs:48`（lane D 后 provider 键在 `pi-peer-agent/src/api-contract.mjs:13`，spawn-api 仅 21 行 barrel）。
  - `docs/ownership.md:74,93` 写 `src/engine.mjs:102` 读 config（lane D 后实际 `pi-project-rules/src/config.mjs:16`；`engine.mjs:102` 现在是 `appendAudit` 区域）。
  - `docs/ownership.md:162` 的 provider 入口仍指 `spawn-api.mjs` 且注册/注销行 `:131/:285`（实际扩展 `:129/:306`）。
  - 建议：只更新本批移动/改行所涉路径（api-contract/config/266/269/524），或对易漂移项改为「符号名」而非行号；避免与 concurrent 脏文件反复冲突。
- **P2-2（写方描述不准确）** `docs/ownership.md:69,78-79` 改成「pi-mailbox 写 `logs/delivered.log`；pi-session-registry 写 `logs/*.log`」，但代码实测双方都写多种 `logs/*.log`：pi-mailbox 经 `pi-mailbox/src/log.mjs:26,50` 写 delivered/dropped/expired/error/teardown/presence/contract-selfcheck-note；registry 经 `pi-session-registry/extensions/pi-session-registry.ts:78` 写 presence/error/teardown/presence-gc。建议改为按事件/文件列举或保留「按子目录分工」原表述，避免误导后续读者把 `error.log` 当成 registry 独占。
- **P2-3（新开关缺专属单测）** `PI_MAILBOX_INJECT`/`PI_MAILBOX_POLL_MS`/`PI_RUNTIME_QUIET`/`PI_SESSION_REGISTRY_OFF` 无单测断言（expected-paths 未含测试文件，测试搜索 4 个 env 均 0 命中）。本次已用 `/tmp` 运行时探针验证短路；建议后续补最小用例（default 开、off/quiet 短路、poll=0 不装 timer）。
- **P2-4（口径变更未在包文档登记）** `pi-wechat-gateway/src/config.ts:90` 从固定 `os.homedir()` 改为 `homeDir()`（`HOME` env 非空优先）。默认进程相同，但自定义 HOME 时行为变化；`pi-wechat-gateway/README.md`/`CHANGELOG.md` 在 baseline-dirty 无法本批更新。建议后续批次补一行说明（与 `pi-hub-client/index.mjs:35-37` 已有说明同口径）。
- **P2-5（leg 判据宽松/无效行）**
  - `legs/c1-docs.sh:5` `grep -q 'logs' pi-session-registry/extensions/pi-session-registry.ts` 缺 `|| fail=1`，是无效检查（结果恒为继续）。
  - `legs/a1-shared.sh` 只 grep `sha256Hex`/`homeDir` 存在性，不验证 hash 等价或 import 来源；本次由 reviewer 用 node 对拍补证。建议腿里加一行 node 断言 slice 长度/输出等价的固定夹具。
- **P2-6（可接受说明：tasks-write 仍大）** `pi-taskboard/src/core/tasks-write.mjs` 902 行，虽满足「入口 < 650」与导出面等价，但写路径仍集中一个大文件；属可接受的本轮最小拆分，后续可再按生命周期写/租约/事件拆。
- **P2-7（可接受说明：非数字 presence 文件名行为边界）** `pi-mailbox/src/contract.mjs:146-154` 现在对非正整数 pid 的 `.json` 名直接判 `presence 不可解析`（旧实现会尝试 JSON.parse）；写方固定 `<pid>.json`（`pi-session-registry/src/registry.mjs:83-93`），实际不会产生此类文件，且 tests 全绿；如需要严格行为保持可仅针对非整数名保留旧解析路径。
- **P2-8（自证说明）** `gate.sh` 的 `s1-surface` 跳过 `.pi/plans/*`，因此 `.pi/plans/handoff-interference-20261219/REPORT.md` 未触发越界；该文件 mtime 早于本计划，判定为既有并发产物，不要求本批处理。

### 关键锚点汇总（便于快速定位）
`pi-plugin-kit/src/paths.mjs:25`、`pi-plugin-kit/index.mjs:14`、`pi-plugin-kit/src/helpers.mjs:51`、`pi-hub-client/index.mjs:44`、`pi-wechat-gateway/src/config.ts:90`、`pi-auto/src/units/session/boot-done.ts:131`、`pi-agent-handoff/src/brief.ts:116`、`pi-auto/src/units/boot/index.ts:175`、`pi-file-write-guard/src/readstate.ts:55`、`pi-mailbox/src/delivery/plan.ts:178`、`pi-peer-agent/src/state.mjs:189`、`pi-session-integrity/src/paths.mjs:88`、`pi-mailbox/index.ts:100,112,174,238-249`、`pi-mailbox/src/contract.mjs:25,138,151`、`pi-session-integrity/src/guard.mjs:46,391`、`web-search/bin/browserfetch.mjs:61-80,178`、`scripts/check-registration-matrix.mjs:187-199,244`、`tools/boundary-gates.mjs:665`、`pi-session-registry/extensions/pi-session-registry.ts:29,70,197,218`、`pi-session-registry/package.json:62-64`、`.pi/responsibility/registration.tsv:80,100`、`docs/ownership.md:34,35,69,74,93,162`、`pi-taskboard/src/core/tasks.mjs:1-18`、`pi-project-rules/src/engine.mjs:22`、`pi-peer-agent/src/spawn-api.mjs:10-21`、`pi-project-rules/src/config.mjs:16`、`pi-peer-agent/src/api-contract.mjs:13`。
