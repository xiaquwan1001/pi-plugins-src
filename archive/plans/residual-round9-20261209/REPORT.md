# REPORT — 残留任务第 9 轮（2026-12-09）

计划与裁定：`PLAN.md`。本批只做「已登记残留」，不新开审计面。

## 0. 一页数字

| 项 | 读数 |
|---|---|
| lane | w1（mailbox 语义）· w2（残留 2 取证，只读）· w3（门禁判据）· h1（hub 协查，mailbox 通信）· w4（r1 findings 修复）· r1（L3 复核） |
| 本批门 | `gate.sh --lane all` → **pass=26 fail=0 skip=0 rc=0**；`--selftest` → **5/0 rc=0** |
| 包测试 | pi-mailbox **77 → 83**（83/83）· pi-plugin-kit 23/23 · pi-auto 112/112 |
| 契约门 | `contract-check` **27/0** |
| typecheck | rc=0 |
| 洁净扫描 | `block=0`（advisory 60）+ `--self-test` pass |
| 既有门 | 第 7 轮门 72/0/13（改前同读数，判据收窄不改结论）· 存档门 **37/2 → 39/0** · wechat-mailbox-retire `--lane A` 9/0 |
| 独立复核 | r1 **PASS**：P0 0 / P1 0 / P2 3 / P3 4；3 条阴性控制全部自己改坏 → 还原 |
| hub 协查 | 已投（`file=…/inbox/2799977/1796819566293-2wwvjk.json`），hub 已回执并落地 |
| 发版 | pi-mailbox **0.8.1**（registry/README/sessions/lock 已同步；`build.py --check` 无漂移；`npm view` 可见；干净装 `/tmp/pi-install-check9` 2 包，`pi-mailbox/contract` 导出 `MESSAGE_ID_MAX=128`/`writeMessage`/`mailboxRoot`，kit 单份） |

## 1. 各 lane 结论

| lane | 结论 | 产物 |
|---|---|---|
| w1 | 异步 reject 改**死信**（`x.json.rejected`，不放回）+ `DrainDeps.onRejected` 推 UI；`dedupeKey` 台账键改 `pi-auto:<key>:<sha12(text)>`（只压逐字重复） | `lanes/w1/{LANE.md,FINDINGS.md}` |
| w2 | 残留 2 **结案**：最后一条 `from:"pi-auto"` 投递 `2026-12-07T06:12:44.631Z`；现役写方只有 `mailbox-send` / hub attached，都不生成该文案 | `lanes/w2/FINDINGS.md` |
| w3 | 4 个 `gate.sh`：版本判据改现读、20 条符号判据改 `hasgrep_code`；未放宽任何判据 | `lanes/w3/{LANE.md,FINDINGS.md}` |
| h1 | hub 已显式设 `PI_HUB_UPLOAD_DIR`（`install` 写入 `hub.env` + unit）；boot 复核通过、文档已收口 | `lanes/h1/{MESSAGE.md,SEND.log,REPLY.md}` |
| w4 | 修 r1 的 F1/F2 + 两个 P3（held 副本随 reject 死信、异步 stale-ctx 与同步同口径、门判据窗口+真实坏样本、契约文案） | `lanes/w4/LANE.md`、`lanes/r1/REVIEW.md` |

## 2. 裁定与结案（相对第 8 轮残留 §7）

1. **残留 1 结案，但结论反转**：原预设「hub 显式 export 后 mailbox 收敛成单根」**不成立** —— hub 的 attached 模式把附件
   路径投给**桌面自开的**会话，那些会话继承不到 hub env。⇒ 双根是**永久契约**（单根只在 env 显式给出时生效）；
   `contract.md` §2.8 / `attachments.ts` 注释 / CHANGELOG 已改写（`grep "收敛成单根|待 hub 显式 export"` = 0 命中）。
2. **残留 2 结案**（w2；r1 抽查确认 `pi-auto/src` 无 `writeMessage`/`mailboxRoot`，`【pi-auto 轻推】` 只剩 `idle.ts` 的进程内 wake）。
3. **残留 3 修复**：异步 reject 不再放回（可能已入队 ⇒ 重投），改死信 + UI 通知；同批同 id 的 held 副本跟进死信。
4. **残留 4（中文真名）仍为人工项**：机制已具备（未跟踪 `scripts/private-patterns.local.mjs` 可加 block 规则），缺「把真名写进去」这一人工动作。
5. **残留 5/6/7 不动**：`.pi/plans` 本机路径属私有仓内部面（公开面整删 + 门兜住）；`pi-undo`/`pi-plugin-kit` 本批零改动；
   第 7 轮 `mergeBatch`/`escapeMode` 维持已裁定（不修/不删）。
6. **`pi-hub-boot-launch-20261208` 结案**：boot 复核（4 个 cwd 全 `would_prompt=no`、`?live=1` 判定一致）与
   CHANGELOG/README 条目由 hub 回执确认；只剩「下次真开机看 journal」这一条时间门。
   hub 第二次回执确认：部署面不再改、其 README 补了「子进程继承 / 桌面会话靠兼容根」的边界口径、台账 P2-4
   改为「双根为契约永久形态」⇒ h1 双向闭环，无待外部项。

## 3. r1 findings 处置

| # | 级别 | 处置 |
|---|---|---|
| F1 门死信判据无判别力 | P2 | w4：窗口改「reject 回调起点 → `where:` 后 600 字」，selftest 坏样本换成**真实回退副本**（改回 `requeueClaimed` ⇒ 门 A 红 + 3 用例红） |
| F2 held 副本 reject 后重投 | P2 | w4：`rejectedIds` + `resolveHeldDuplicate()`（settle 时按台账/被拒/放回三判）；repro 修前总 2 次 `send` → 修后 1 次、第二轮 0 次、两份 `.rejected` |
| F3 缺 `lanes/{w1,w3}/FINDINGS.md` | P2 | L0 补两个 FINDINGS（只放结论 + 指针，读数真源仍 LANE.md，避免两份漂移） |
| 异步 stale-ctx 与同步口径不一致 | P3 | w4：先判 `isStaleCtx` ⇒ `onStaleContext` + 放回（件留给新会话），其余死信 |
| 契约 notify 文案与实现不一致 | P3 | w4 同步 |
| `attachments.ts` 属计划外文件 | P3 | PLAN 增「计划外但已登记」一行（仅注释改动） |
| 本轮新门的裸 `hasgrep` | P3 | w4 改 `hasgrep_code` |

## 4. 新残留（如实登记）

1. **`state/delivered-ids.json` 的 `ids` 环（1000 条）不 gc**：只有 TTL 剔除与环形上限，「持久目录」的运维口径仍待写进 README（w6 §5.4）。
2. **异步 reject 的可见性依赖 UI**：`ctx` 已拆时只剩 `error.log`；`pi -p` 场景没有任何提示（死信文件保留 7 天，够事后查）。
3. **docs-health 4 WARN（与本批无关；首轮 5 条中 hub 侧 `pi-hub-suite/README.md:12` 已由其自己修掉）**：均为别的项目 README 的 `readme-path-missing`（含 `~/pi-plugins/README.md:79`
   的 `~/.pi/agent/local-packages/`，今日 12:0x 之后出现的漂移，本批未触碰该 README 生成源）。

## 5. 门与自证

- 新增判据：`A:w1 异步 reject 走死信不放回`（结构化窗口 + 真实回退坏样本）、`A:w1 跨批台账键含 sha12`、
  `A:w2`（取证落盘/结论/命令）、`A:w3`（版本现读/判据收窄/无旧文本判据）、`A:h1`（协查件与回执）。
- 判据自证：`--selftest` 5 条（`hasgrep_code` 只命中注释必红、代码行必绿；死信判据对真实回退必红、对现状必绿；
  存档门对旧版本字面量必红）。
- 阴性控制总量：w1 3 条、w3 3 条、w4 2 条、r1 独立 3 条（含 reviewer 自己改坏 `settle.ts` 唯一代码行证明旧裸 grep 假绿）。

## 6. 发布与推送

| 动作 | 读数 |
|---|---|
| 提交 | `4c7dbcc` 代码+门禁+版本/生成物 · `4c62efa` 计划目录 |
| npm | `pi-mailbox@0.8.1` 已发布（`npm-pub publish -w pi-mailbox`，rc=0；`npm view` 约 195s 后可见；`shasum ed0dea0f…`） |
| tag | `pi-mailbox@0.8.1` 已推 origin + ustc |
| 双推送 | `a717374..4c62efa`（github / ustc 同步） |
| 本仓 CI | `main` push **success**（5m5s，含 tag 触发的 1m17s） |
| 公开快照 | `export-public-snapshot.sh` ⇒ 3.4 MB / **262 文件** / `block=0 advisory=13`；快照仓 `adfae89 → 30799af`；`check-release-face --verify-snapshot` **13/0**（12 包版本一致）；快照 CI **success**（57s 级） |
| docs-health | 0 FAIL / **4** WARN / 0 NOTE（4 条都在别的项目 README，与本批无关） |
