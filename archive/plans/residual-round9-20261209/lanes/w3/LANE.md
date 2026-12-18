# lane w3 — 门禁判据整改：版本现读 + 注释不算命中（只改 gate.sh）

## ① 边界
- 可写：`.pi/plans/**/gate.sh`（本轮已知两处：`archive-and-design-remediation-20261208`、
  `plugin-audit-round7-20261209`；扫描中发现的同类**当前态**判据可一并修）。
- **不可写**：任何产品代码、`package.json`、`registry.tsv`、`scripts/`、文档。
- 不 commit。外部命令套 `timeout -k`。

## ② 已定背景
- 存档门现状 **fail=2**（L0 实测）：`A:web-search 版本已抬到 0.3.2`、`A:web-search pin mcp-stdio-server 0.1.0`
  都是第 8 轮的**当时版本**，如今 web-search 已是 0.3.5 / pin 0.2.2 ⇒ 判据在追版本，不是追不变量。
- 第 7 轮门有若干 `hasgrep` 判据可被「随手加一句注释」满足（round7 REPORT §5.7）。`scripts/gate-lib.sh`
  已有 `hasgrep_code`（行首 `#` / `//` / `*` / `<!--` 不算命中）。

## ③ 任务
1. **存档门两条改「现读」**：
   - 版本判据改成「已抬过本批基线」的动态式（例如 `!= "0.3.1"` 或 `>= 0.3.2`），注释写清「为什么不再写死」；
   - pin 判据改成「`web-search` 的 `dependencies.mcp-stdio-server` 与 `mcp-stdio-server/package.json` 的
     `version` 相等」（这才是真不变量）。判据 id 可保留原名，但说明改成不变量名。
2. **扫全仓 gate 的版本字面量**：`grep -nE "0\.[0-9]+\.[0-9]+" .pi/plans/*/gate.sh` 逐条分类 ——
   - **当前态判据**（断言「现在仓库/发布面是什么」）⇒ 改为现读 `package.json`/`registry.tsv`；
   - **历史批次事实**（断言「那一批确实发了 X」）⇒ 保留，但在该行上方加一行 `# 历史口径：<批次日期> 发布 X，勿改为现读`。
3. **第 7 轮门收窄**：把「符号必须在代码里存在」的 `hasgrep` 改成 `hasgrep_code`
   （候选：`pendingTimer`、`pendingSeq`、`PI_AUTO_SETTLE_FALLBACK_MS`、`idle-cleared`、
   `renew-handoff-done`、`bg-index-pruned`、`orderOf:`、`EMPTY_INBOX_DIR_AGE_MS`、`event: "dispatch"`、
   `fromPid`、`dispatch-failed` …；判据读的是 README/CHANGELOG 的**保持 `hasgrep`**）。
   **不得改变任何判据的通过/失败结论**（除注释命中这一类应变为红）。
4. **不得放宽**：任何判据不允许为了变绿而删条件；变绿必须靠「换成真不变量」。

## ④ 验收（读数写进本文件）
```
timeout -k 10 180 bash .pi/plans/plugin-audit-round7-20261209/gate.sh --lane all --fast   # fail=0
timeout -k 10 180 bash .pi/plans/archive-and-design-remediation-20261208/gate.sh --lane all --fast  # fail=0
bash .pi/plans/residual-round9-20261209/gate.sh --lane w3                                # fail=0
bash .pi/plans/residual-round9-20261209/gate.sh --selftest                               # fail=0
```
阴性控制（必做，各一行读数）：
- 在 `pi-auto/src/units/session/settle.ts` **注释里**注入 `pendingSeq: fake`（临时，改完立刻还原）⇒
  收窄后的判据必须红；还原后绿。
- 在存档门把 pin 判据改回 `=='0.1.0'`（临时）⇒ 该判据红；还原后绿。

## ⑤ 交付
本文件追加「读数 / 逐条分类表 / 阴性控制」段。回报 L0 ≤20 行。

## ⑥ 读数（2026-12-09，w3 自跑，外层一律 `timeout -k 10`）

| 命令 | rc | 读数 |
|---|---|---|
| `plugin-audit-round7-20261209/gate.sh --lane all --fast` | 0 | 修前 pass=72/fail=0/skip=13 → 修后 **72/0/13（结论不变）** |
| `archive-and-design-remediation-20261208/gate.sh --lane all --fast` | 0 | 修前 **pass=37 fail=2** → 修后 **pass=39 fail=0** |
| `residual-round9-20261209/gate.sh --lane w3` | 0 | 修前 **pass=1 fail=3** → 修后 **pass=4 fail=0** |
| `residual-round9-20261209/gate.sh --selftest` | 0 | 修前 pass=4 fail=1 → 修后 **pass=5 fail=0** |
| `wechat-mailbox-retire-20261207/gate.sh --lane A`（扫描出的同类漂移） | 0 | 修前 A7 红（断言 0.5.0/0.6.2，现为 0.7.0/0.8.0）→ 修后 **pass=9 fail=0** |

w1 面插曲（如实记录）：selftest 第一次跑时 `T:死信判据对坏样本必红` FAIL、`对现状必绿` PASS ——
同一分钟内 w1 正在改 `pi-mailbox/src/delivery.ts` 的 `where:` 形态，selftest 的 sed 坏样本不再生效。
复跑转绿。w3 **未改动** delivery.ts，这批读数波动属 w1 面。

## ⑦ 逐条分类表（`grep -nE "0\.[0-9]+\.[0-9]+" .pi/plans/*/gate.sh`）

| 位置 | 字面量 | 分类 | 处置 |
|---|---|---|---|
| archive…/gate.sh （原 244–247） | web-search `0.3.2` / pin `0.1.0` | **当前态判据**（追版本） | 改现读：① 版本下限 `>= (0,3,2)`（只锁不退化）；② pin == `mcp-stdio-server/package.json` 的 `version`（真不变量） |
| wechat-mailbox-retire…/gate.sh:31（原） | wechat `0.5.0` / mailbox `0.6.2` | **当前态判据**（已过期，实测红） | 改现读：两侧 `package.json` version ↔ `registry.tsv` 的 `npm:<pkg>@<v>` 一致 |
| archive…/gate.sh:249 | 同上（注释） | **历史批次事实**（那批发的是 0.3.2/0.1.0） | 保留，已加 `# 历史口径：…` |
| wechat-mailbox-retire…/gate.sh:34 | 同上（注释） | **历史批次事实** | 保留，已加 `# 历史口径：…` |
| plugin-native-remediation…/gate.sh:191-192 | tag `legacy-fork-0.1.0` | **历史批次事实**（退役 tag 名，非现读版本） | 保留，已加 `# 历史口径：…` |
| monorepo-20261206/gate.sh:55 | wechat `0.5.0` | 非判据（历史说明注释） | 不动（不是断言，且已写明「0.5.0 删掉…」） |
| residual-round9…/gate.sh:85 / :133 | `0.3.2` / `0.1.0` | **阴性控制样本**（必须留旧值才有判别力） | 不动 |

## ⑧ 阴性控制（各一行读数）

1. **注释注入（本 lane 必做项，两读数）**
   - LANE 原写法（在 `settle.ts` 注释里注入 `pendingSeq: fake`）：**绿**。原因是该判据扫的是**整个目录**
     `pi-auto/src/units/session`，而 `runtime.ts:91` 有真代码命中 —— 这条注入**证明不了**收窄，见下一条。
   - 有效写法（把 `settle.ts:242` 那行 audit 注释掉、词只留在注释里）：`FAIL A:w1 aborted settle 有审计 只有注释命中 /idle-cleared/（代码里没有）`；
     同一文件用旧裸 `hasgrep` 对照 = **PASS（假绿）**；`cp` 还原后 `git diff --stat` 为空、判据回 **PASS**。
2. **存档门 pin 改回 `=='0.1.0'`**：`FAIL A:web-search pin mcp-stdio-server 等于本地包版本`（pass=6 fail=1）；还原后 PASS（7/0）。
3. 全仓复扫：`grep -nE "0\.[0-9]+\.[0-9]+" .pi/plans/*/gate.sh` 已无「当前态判据」型字面量（只剩注释/控制样本）。
