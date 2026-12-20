# LANE-p6 — 文档 / README / CHANGELOG 同步（keepalive-align-r2 P-6）

**状态**：done（gate --lane p6 绿）｜**依赖**：P-1（waiting 双轨实装已在树）、P-2/P-3/P-5（dd98d6a）
**边界**：`pi-auto-core/README.md`、`pi-auto-core/CHANGELOG.md`、根 `README.md`、`docs/ownership.md`、`docs/capabilities.md`、`registry.tsv`（仅 pi-auto / pi-auto-core 两行 summary 列，经 supervisor 裁定「选 C」授权）

## 1. 改动

### pi-auto-core/README.md（接续上轮 502 中断时的未提交改动，校验后保留并补齐）
- 首段/安装段消费方补 `pi-auto-boot` / `pi-taskboard` / `pi-mailbox` / `pi-agent-handoff`，依赖范围 `^0.4.0`。
- 导出面补 waiting 组（按 `src/waiting.mjs` + `contract.mjs` + `index.mjs` 实际导出核对）：`WAITING_SOURCES`（`["mailbox","taskboard"]`）/`WAITING_GRACE_MS`（`30*60*1000`，30min）/`WAITING_CONTRACT_VERSION`（3）/`waitingRoot`/`waitingPath`/`waitingBySessionDir`/`waitingBySessionPath`/`isOwnWaitingEntry`/`writeWaitingForSession`/`removeWaitingForSession`/`writeWaitingEntry`/`removeWaitingEntries`/`readWaitingEntriesForSession`/`readWaitingEnvelope`/`readWaitingBySessionEnvelope`/`readWaitingEntries`/`validExpectWake`/`sortEntries`/`resolveSessionPid`/`pruneWaiting`；契约段补 `waitingPath`。
- 新增「等待箱（waiting / expectWake，contract v3）」整节：双轨落点表（`waiting/by-session/<sessionId>.json` 离线真源 vs `waiting/<pid>.json` 在线投影 + 各自信封形状）、条目光盘形状（`source` 词表 `mailbox|taskboard`，`subagent` 已移除；`ref` 必填非空；`since` = 最近一次同 `source+ref` 登记/刷新时间；`deadline` 或 `null`）、读写语义（始终写 by-session / 在线双写 / 双撤 / 读合并去重取更晚 + 读时剪枝 / `validExpectWake` / 坏件 fail-open / `pruneWaiting` 语义与返回）、最小可跑示例代码。
- 排障段补 waiting 四类（离线看不到 / `deadline=null` 30min 失效与读剪枝 / 只读到 pid 投影 / 同 `(source,ref)` 残留）；env 表状态根补 `waiting + waiting/by-session`。

### pi-auto-core/CHANGELOG.md（同接续，保留）
- 顶部新增 `## 0.4.0（未发布）— 2026-12-20`：Q1 waiting 双轨（additive）、Q4 `deadline=null` → `since + WAITING_GRACE_MS`(30min) + 读剪枝 + `pruneWaiting`、Q6 词表收窄（`subagent` 移除）、导出/类型同步（`pi-auto-unattended/contract` 转出）、用例 `pi-auto-core` 12 → 22（`test/waiting-dual-track.test.mjs` 10 例；核对 core.test 12 + waiting-dual-track 10 = 22；P-7 新增 `fixtures.test.mjs` 5 例不计入本条）、未发布声明（本地 0.4.0 / npm 0.3.0）。

### docs/ownership.md（U5 现行口径）
- `§2 边界补充` 12-19 lane B 拆分条目里的「`pi-auto-unattended/contract` 出口 ABI（`AUTO_API_VERSION=2`）不变」改为「出口 ABI 不变（当时为契约 v2；2026-12-20 已按 v3 additive 加 `waiting`/`expectWake[]`，现行版本见 §4 契约表）」。
- `§2` 状态根行 `<agentDir>/state/auto/**` 子目录列举补 `waiting + waiting/by-session`。
- `§2 边界补充` 新增「2026-12-20 等待箱 waiting 双轨（keepalive-align-r2 P-1）」条目：两轨路径/信封、只经 core `contract` 读写（双写/双撤/读合并/`pruneWaiting`/30min/词表）、写方 `pi-mailbox`（`source:"mailbox"`、`deadline=queuedAt+7d`）与 `pi-taskboard`（`notify.deferred` 写 / sent/清租约撤）、读者 `describeSession` + 仓外 hub 只经 contract 不直读目录；标明 G2 `STATE_ROOTS` writers 集合本轮未改（真源在 `tools/boundary-gates.mjs`）。
- `§4` 契约表「判活视图（只读）」行版本常量改 **3**（v2 字段保留 + v3 `waiting`/`expectWake[]`；`parked = keepAlive || pendingWork || waiting`），入口补「转出 waiting 新导出」，消费方口径改按 v2/v3 双读 + 等待箱双轨只经 contract 观察不直读目录。
- 历史版本记录（12-19 段落其余内容）未篡改。

### docs/capabilities.md
- `§1` `pi-auto-core` 现行条目：`contract.mjs` 补 waiting 双轨导出清单。
- `§1` 新增「2026-12-20 keepalive-align-r2 P-1」段落：waiting 双轨/读剪枝/`pruneWaiting`/`WAITING_GRACE_MS` 30min 同 hub 口径/`WAITING_SOURCES=["mailbox","taskboard"]`；Q2/Q3/Q6 要点（session 目标默认 `--queue-if-offline`、`queued` 回执记冻结事件 `notify.deferred` 封存 outbox 不删行、`notify.expired` 仅留不可排队目标、mailbox waiting `{source:"mailbox", ref, since, deadline=queuedAt+7d}` 与认领/GC 撤、Q3 离线唤醒 = `POST /v1/sessions {id,cwd}` resume opt-in 默认关、预检 inactive/handedOffTo/子会话/存在性）。
- `§1` 12-19「阶段 0 + lease 拆分」的 `pi-auto-core@0.2.0`/`pi-auto-lease@0.1.0` 是**历史记录**，未改。
- `§3` 归属表 `waiting-owner` 行：现状实现补 waiting 读写助手 + 调用方（`pi-mailbox`/`pi-taskboard`），动作列补 P-1 说明；capability id 未变（仍 `waiting-owner`，与 G5 一一对应）。

### 根 README.md + registry.tsv（版本漂移，以 registry 为生成真源）
- 经 supervisor 裁定「选 C」：改 `registry.tsv` 仅 `pi-auto` / `pi-auto-core` 两行 **summary 列** `AUTO_API_VERSION=2` → `3`（status 列里的历史版本条目 7.0.0 / 0.1.0 的 `AUTO_API_VERSION=2` 保留不动；其他列/行零改动）。
- 用 `build.py` 的 `build_readme(load_registry())` 重新生成根 `README.md`（与 registry 完全一致）：修好 pi-auto-core `npm:pi-auto-core@0.3.0（本地 0.4.0 未发布）`（旧 `0.1.1（本地 0.2.0 未发布）`）、pi-auto-lease `npm:pi-auto-lease@0.2.0`（旧未发布）、pi-auto-timer/bg `0.2.0`、pi-auto `npm:pi-auto-unattended@7.4.0`、pi-agent-handoff `0.14.0`、pi-file-write-guard `0.6.0`、pi-bash-guard `0.1.0`、pi-taskboard `0.4.0`、pi-mailbox `0.14.0`、pi-peer-agent `0.7.0`、pi-plugins-ecosystem 0.3.25，以及「加载顺序」settings.packages 快照（16→18 项）；历史状态文本随 registry 保留。
- 校验：`pi-plugins check` → `无漂移`（rc=0）。

## 2. 关键词核对结果（实测）

| 断言 | 结果 |
|---|---|
| `grep -c by-session pi-auto-core/README.md` | 12 |
| `grep -c pruneWaiting pi-auto-core/README.md` | 6 |
| `grep -c 30 pi-auto-core/README.md` | 4（含 `30 * 60 * 1000` / 30min） |
| 导出面关键词（按现行导出逐个 grep pi-auto-core/README.md） | `writeWaitingForSession` 5 / `removeWaitingForSession` 5 / `readWaitingEntriesForSession` 6 / `validExpectWake` 2 / `WAITING_SOURCES` 2 / `WAITING_GRACE_MS` 4 / `waitingBySessionDir` 1 / `waitingBySessionPath` 1 / `waitingRoot` 2 / `resolveSessionPid` 2 / `pruneWaiting` 6（全部命中） |
| `grep -c "AUTO_API_VERSION=2" docs/ownership.md` | **0** |
| `grep -c "0.4.0（未发布）" pi-auto-core/CHANGELOG.md` | 1 |
| README.md `AUTO_API_VERSION=[0-9]` 分布 | `=3` ×2（现行 pi-auto / pi-auto-core summary）、`=2` ×2（历史 0.1.0 / 7.0.0 条目）、`=1` ×1（历史 5.1.0） |
| `node tests/contracts/contract-check.mjs \| tail -1` | `SUMMARY pass=34 fail=0` |
| `node tools/boundary-gates.mjs g5 \| tail -1` | `G5 capabilities=27 violations=0 root=/home/xuqianhui/pi-plugins` |
| `pi-plugins check` | `无漂移`（rc=0） |

## 3. gate

`bash .pi/plans/keepalive-align-r2/gate.sh --lane p6` → **gate 退出码：0**（五腿：core-readme-waiting / ownership-current / lane-report / contract-check / g5 全 PASS）。

## 4. 未修 / 越界项登记（不在 P-6 写面，留给父会话或对应 lane）

1. `docs/night-ops.md`（**越界未改**）：仍写 `pi-auto-lease@0.1.0` / `pi-auto-timer@0.2.0` / `pi-auto-bg@0.2.0 尚未发到 npm` 等旧口径（有 `scripts/check-night-ops.mjs` 机检）。属运维文档，不在本轮 expected-paths 的 P-6 行；若需同轮修正请父会话另派或扩写面。
2. `pi-auto-core/README.md` 里 `pi-auto-core@0.4.0` 与各消费方依赖范围 `^0.4.0` 是**本地未发布**口径：npm 上 core 仍 0.3.0。发版后需按发布规则把 README/registry 的「未发布」字样收口（父会话收口项）。
3. `registry.tsv` 的 pi-auto-core status 列最新条目仍列到 `活跃 0.2.0`（0.3.0 / 0.4.0 条目状态列未由本 lane 写；0.3.0/0.4.0 的 CHANGELOG 已存在）。按 supervisor 裁定只改了两行 summary 列，status 历史列未动；如需补 0.3.0/0.4.0 的 status 条目归 P-1/父会话。
4. `docs/ownership.md §2` 的 G2 `STATE_ROOTS` writers 是 `tools/boundary-gates.mjs` 真源（waiting 写方 pi-mailbox/pi-taskboard 经 core helper）：本轮**未**改 G2 断言表（不在写面），g5/contract-check 绿；若后续要 G2 显式登记 waiting 写方，需改 `tools/boundary-gates.mjs`。
5. `pi-taskboard` Q3 离线唤醒（pump opt-in，`POST /v1/sessions {id,cwd}` resume）在文档里只记冻结口径，不写尚未落盘的文件路径（P-4 并行中）。
6. `pi-auto-core/test/fixtures.test.mjs` 为 P-7 进行中新增（5 例，untracked），本 lane 未触碰也未把「用例 22」改成 27（P-7 收口后由父会话/P-1 对账 registry 用例数）。
