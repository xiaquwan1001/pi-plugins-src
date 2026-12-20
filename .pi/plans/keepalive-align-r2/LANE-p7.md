# LANE-p7（P-7：handoff provider 按 kind 推导 relation（Q8c）+ Q10 plugin 跨仓夹具）

**状态**：完成（gate p7 全绿）｜**基线**：`dd98d6a`（P-1/P-2/P-3/P-5 已提交）｜**lane**：P-7（keepalive-align-r2 plugin 侧）
**上游依据**：`/home/xuqianhui/pi-hub/.pi/plans/session-keepalive-align-r2/{DECISIONS-R2.md,IMPL-PLAN.md}`（Q8c/Q10 + §3 P-7）+ 本仓 `.pi/plans/keepalive-align-r2/{PLAN.md,expected-paths.txt}`

## 1. 范围（做到什么）

1. **Q8c relation 推导（防御性，显式 relation 永不被 kind 覆盖）**
   - `pi-agent-handoff/src/providers/hub.ts`：
     - 新增 `HubRelation = "handoff" | "spawn" | "relay" | "fork"`（`HubSubmitInput.relation` 复用）；
     - 新增导出 `relationFor(input)`：`input.relation ?? (input.kind === "relay" ? "relay" : "handoff")`；
     - `HubSubmitInput.kind` 词表 additive 增 `"relay"`（只影响可达类型，POST 载荷 `kind` 原样透传）；
     - `hubSubmit` 的 POST 载荷 `relation: relationFor(input)`（原 `input.relation ?? "handoff"`）。
   - `pi-agent-handoff/src/provider.ts`：
     - 引入 `relationFor`；`HandoffKind` additive 增 `"relay"`；`HandoffSubmitInput` 新增可选 `relation?: HubRelation`；
     - hub 路径 `hubSubmit` 调用由硬编码 `relation: "handoff"` 改为 `relation: relationFor({ kind: input.kind, relation: input.relation })`
       （无 relay 调用方且未传 relation 时仍恒 `handoff`，旧行为不变）。
2. **Q10 plugin 夹具（与 hub H-5 同份样本）**：落盘 `.pi/plans/keepalive-align-r2/evidence/fixtures/keepalive-r2/`
   19 个样本 + `README.md` + `manifest.json`（`fixedNow` + `mirrorForH5` + `sha256`），全部按 P-1/P-2/P-3 已实现格式与 DECISIONS-R2 冻结形状。
3. **消费测试**：新建 `pi-auto-core/test/fixtures.test.mjs`（5 用例）——
   - manifest 自校验（镜像集 = 盘上样本，逐个 sha256 对齐 H-5 基线）；
   - waiting 正样本经 P-1 `readWaitingBySessionEnvelope`/`readWaitingEntriesForSession`/`validExpectWake` 识别；
   - pid 投影模板（在线身份绑定当前测试进程）与 by-session 合并去重取更晚 deadline；
   - 坏样本（坏 JSON / 缺 source / 缺 ref / 过期 / sessionId 不符 / 身份不符 pid / null-deadline 超 30min 宽限）全部丢弃；
   - pending/outbox/queued stdout 结构与关键字段断言 + 跨表一致性（waiting mailbox/msg-1 ↔ pending msg-1 ↔ queued stdout ↔ outbox sealed 哨兵）。

## 2. 改动文件

| 文件 | 改动 |
|---|---|
| `pi-agent-handoff/src/providers/hub.ts` | 新增 `HubRelation` / `relationFor`；`HubSubmitInput.kind` 增 `"relay"`；payload `relation: relationFor(input)` |
| `pi-agent-handoff/src/provider.ts` | `HandoffKind` 增 `"relay"`；`HandoffSubmitInput.relation?`；hub 提交 `relation: relationFor({kind, relation})` |
| `pi-agent-handoff/test/hub-provider.test.mjs` | 新增 Q8c 用例（传输层 + provider 接线：显式优先 / kind=relay⇒relay / 默认 handoff / relationFor 单测） |
| `pi-auto-core/test/fixtures.test.mjs`（新） | 5 用例消费夹具（manifest 自校验、waiting 正/坏、pid 合并、pending/outbox/queued schema） |
| `.pi/plans/keepalive-align-r2/evidence/fixtures/keepalive-r2/**`（新） | 19 样本 + README.md + manifest.json |
| `.pi/plans/keepalive-align-r2/LANE-p7.md` | 本报告 |

未改：其他包/docs/`registry.tsv`/hub 仓；未 commit/tag/push、未 `git add`、未写生产状态。
（注：运行期工作区另见其它 lane 对 `PLAN.md`/`expected-paths.txt`/`pi-auto-core/{README,CHANGELOG}.md` 的并发改动，非本 lane 所为，未触碰。）

## 3. 夹具清单与 sha256（`manifest.json#mirrorForH5`，供 hub H-5 同份 hash 对齐）

| 相对路径 | sha256 | 类型/用途 |
|---|---|---|
| `waiting/by-session/sess-fixture-1.json` | `f176c10c9077493a059628c193c6bbd6552a5f745d0c3594c25f862fe899c4cc` | 正：mailbox/msg-1 + taskboard/task-1 |
| `waiting/by-session/sess-null-deadline-valid.json` | `0c777cf7abaa952eae237ca19eee7822714142ffc3513c2a912dfbcd0f123124` | 正：null-deadline 10min（<30min）有效 |
| `waiting/by-session/sess-bad-json.json` | `b816c43f26f773fee663a298f5457b2a71b1e44ca15a656dc4dff3ae83e7db97` | 坏：坏 JSON |
| `waiting/by-session/sess-bad-missing-source.json` | `5d74b9f99b37425a43217436bc5f72cfc1fed4028dd985da7d8474044d18422c` | 坏：缺 source |
| `waiting/by-session/sess-bad-missing-ref.json` | `a38ac65014458f58eb890ba4465c60aef81c73bfc17aa14ed69671327e02ab09` | 坏：缺 ref |
| `waiting/by-session/sess-bad-expired.json` | `2fe646f7db739cbecd79c11a6c06e6a56cf8a388b1ad45d6c5ada9fa246ab5e8` | 坏：deadline 已过 |
| `waiting/by-session/sess-bad-session-mismatch.json` | `b93a406e13306e9a4c1609881b07d369f310576b2b320c2d4d271c3cd0e2d3b1` | 坏：sessionId 与文件名不符 |
| `waiting/by-session/sess-stale-null-deadline.json` | `716a1ce53c865be425f5cb8f5c234f5f309a332b8fec31f11688bc394b2bcd65` | 坏（过期）：null-deadline 40min ≥30min |
| `waiting/424242.json` | `40221acaa055ea8b7558bb36e10ba4a29b75d3cc5c6c5dc397db7c74cb2fd5cc` | 正（pid 投影模板）：task-1 更晚 deadline 12:30 |
| `waiting/424243.json` | `a4f1b85756ac12c77c9cb238cd1c888c4986067f8edbea541eb730c61e9a96f8` | 坏：坏 JSON |
| `waiting/424244.json` | `20d6f03b88c468b6c9647182e08624cd154d4f73d4b7370f006ea4d2eb8cfac3` | 坏：信封 pid=999999 与文件名不符 |
| `pending/sess-fixture-1/msg-1.json` | `3d2f9d026df056cb480c391a60d37dbc734d0674cfa7050eecf4dff4fde45cb3` | 正：消息载荷 |
| `pending/sess-fixture-1/msg-bad-json.json` | `08218acd34889280fe93d65547c9f3cf0c57c8a4aff91799073733a6e2b5f8ac` | 坏：坏 JSON |
| `pending/sess-fixture-1/msg-dup.json` | `e6ad9393b7006b83b071bdf3c4f4ec087956cfba1c117e36ffa0ce90afc285b0` | 重复 A（id=msg-dup） |
| `pending/sess-fixture-1/msg-dup-copy.json` | `be8be0928a9bba80f1ed52deab23b77d3113f324c4466b6ae86e0374572a63ad` | 重复 B（同 id） |
| `outbox/row.json` | `b55fd677138ffba5a97b8da4e28943d4b0203d7f9f118727eef8bf092de0be88` | outbox 行（session 目标 + 15s 退避 + 30min deadline） |
| `outbox/row-sealed.json` | `b756c14c26932ed17ca5f8ac68abab928ce44ead1b52f6b496d279db683c47b1` | outbox 封存行（`9999-12-31T23:59:59.999Z` + `sealed:deferred`） |
| `mailbox-send/queued.stdout.txt` | `b7890f7da7585048c077b768e28754515153ecb4165fb1eb5ab031727100653d` | queued 回执文本（正） |
| `mailbox-send/online.stdout.txt` | `d0fae50b9c9a8c1971994436ab1753b78e534526a43a760ffea22c523105bdc8` | 在线投递回执（负：无 queued 行） |

`manifest.json`：`fixedNow=2026-12-20T12:00:00.000Z`、`mirrorForH5` 列全部 19 个文件、`sha256` 逐文件；README.md 写清样本类型、H-5 同份对齐集合与在线 pid 身份绑定口径（模板保 hash、测试消费时只绑定 `pid/procStart` 到当前进程）。

## 4. 测试（正控 + 阴控）

- `node --test pi-agent-handoff/test/hub-provider.test.mjs`：**tests 8 / pass 8 / fail 0**（原 7 + 新 Q8c 1）。
- `node --test pi-auto-core/test/fixtures.test.mjs`：**tests 5 / pass 5 / fail 0**。
- `node --test pi-agent-handoff/test/*.test.mjs` 全包：tests 155 / pass 149 / fail 0 / skipped 6（原状）。

## 5. 阴控记录（真实改坏实现 → 测试红 → 恢复；sha256 校验）

备份：`/tmp/p7-hub.ts.bak`、`/tmp/p7-provider.ts.bak`、`/tmp/p7-sess-fixture-1.json.bak`；原 sha256 见 `/tmp/p7-sha.txt`：
`hub.ts c25e3af2…`、`provider.ts 40b417ce…`、`sess-fixture-1.json f176c10c…`。每次恢复后 `sha256sum -c` 均 `OK`，复跑全绿。

1. **M1（Q8c）让 kind=relay 覆盖显式 relation**：`hub.ts#relationFor` 改为 `input.kind === "relay" ? "relay" : (input.relation ?? "handoff")`（`"relay"`）。
   → `node --test pi-agent-handoff/test/hub-provider.test.mjs` **红**：`fail 1`（Q8c 用例，`AssertionError: 显式 relation 永不被 kind=relay 覆盖`），exit 1；恢复后 8/8 绿。
2. **M2（Q8c）provider 硬编码 relation="handoff"**（回退 `provider.ts` 的 `relationFor` 调用）：
   → **红**：`fail 1`（Q8c 用例，`AssertionError: provider: kind=relay 未传 relation ⇒ relay`），exit 1；恢复后 8/8 绿。
3. **M3（夹具同份 hash 对齐）把 `sess-fixture-1.json` 的 mailbox deadline 改 7d→8d**（`2026-12-27`→`2026-12-28`）：
   → `node --test pi-auto-core/test/fixtures.test.mjs` **红**：`fail 2`（manifest sha256 断言 `waiting/by-session/sess-fixture-1.json sha256 与 manifest 一致` + 正样本 7d 断言），exit 1；恢复后 5/5 绿。
4. 坏样本丢弃的反向断言常驻于 `fixtures.test.mjs`（坏 JSON/缺 source/缺 ref/过期/sessionId 不符/pid 身份不符 ⇒ `null`/`[]`）；未改 P-1 实现（不在 P-7 文件边界）。

## 6. gate

- 命令：`bash .pi/plans/keepalive-align-r2/gate.sh --lane p7`
- **gate 退出码：0**（leg 内 `PASS relay-derive / fixtures-exist / lane-report / handoff-test / contract-check / g5`）

## 7. 待裁定 / 交接

1. **H-5 对齐**：hub 侧 H-5 需把 `evidence/fixtures/keepalive-r2/` 除 `README.md`/`manifest.json` 外的 19 个文件按同相对路径复制，并用 `manifest.json#sha256` 逐项校验（同份 hash）。`waiting/<pid>.json` 正样本是身份模板（pid/procStart 占位），hub 只按 contract 形状消费、不读盘，可直接用同份 JSON。
2. **`HandoffKind` 新增 `"relay"`** 属 additive 类型放宽；无现有调用方传 `kind:"relay"`（pi-auto 仍只传 renew/auto/tool），行为不变。provider `compose` 对 relay 未传 brief 会走 mechanical 分支（与未知 kind 同现状），relay 调用方应显式传 brief；若父会话要求 relay 专用 brief 口径请另裁。
3. 未做（需授权/其他 lane）：D-1 受控演练（需用户授权）、发版/push、hub 仓（未碰）。

## 8. 接续复核（同一工单续跑，未推翻既有落盘）

- 接续检查：`git status`/`git diff` 确认上一轮改动完整在盘（`provider.ts`/`providers/hub.ts`/`hub-provider.test.mjs`/`fixtures.test.mjs`/`evidence/fixtures/keepalive-r2/**`），本 lane 未触碰 `pi-taskboard`、`docs/README`、`registry.tsv`、hub 仓；无 staged 文件（`git diff --cached` 为空）。
- 亲自复跑：
  - `bash .pi/plans/keepalive-align-r2/gate.sh --lane p7` ⇒ **gate 退出码：0**（`SUMMARY pass=1 fail=0 skip=0`，leg 内 relay-derive / fixtures-exist / lane-report / handoff-test / contract-check / g5 全 PASS）。
  - `node --test pi-agent-handoff/test/*.test.mjs` ⇒ tests 155 / pass 149 / fail 0 / skipped 6。
  - `node --test pi-auto-core/test/*.test.mjs` ⇒ tests 27 / pass 27 / fail 0。
- 复核阴控（备份 → 改坏 → 红 → 恢复 → sha256 OK → 绿）：
  1. M1 重跑：`hub.ts#relationFor` 临时改为 `kind === "relay" ? "relay" : (input.relation ?? "handoff")`（让 kind 覆盖显式 relation）⇒ `node --test pi-agent-handoff/test/hub-provider.test.mjs` **红**（fail 1，`AssertionError: 显式 relation 永不被 kind=relay 覆盖`，rc=1）；恢复后 `hub.ts` sha256 `c25e3af2…` 校验 OK，8/8 绿。
  2. M3 重跑：`waiting/by-session/sess-fixture-1.json` 的 mailbox deadline 临时 7d→8d（`2026-12-27`→`2026-12-28`）⇒ `node --test pi-auto-core/test/fixtures.test.mjs` **红**（fail 2：manifest sha256 断言 + 7d 断言，rc=1）；恢复后该文件 sha256 `f176c10c…` 校验 OK，5/5 绿。
- 夹具形状复核：与 P-1 `pi-auto-core/src/waiting.mjs`（信封 contractVersion 3 / by-session 去 pid / normalizeEntry / 30min null 口径）、P-3 `pi-mailbox/bin/mailbox-send#queueOffline`（pending payload + `queued id=… session=… file=…`）、P-2 `pi-taskboard/src/db.mjs#notify_outbox` 列定义与 `notify.mjs`（15s 退避 / 30min deadline / `9999-12-31T23:59:59.999Z` 封存哨兵 / `sealed:deferred`）逐一核对一致。
