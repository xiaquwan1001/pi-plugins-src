# R 批复核台账（独立 reviewer，不吃 worker 自报）

日期 2026-12-11 · 基准 commit `c2d42f4`（工作树未提交区间）

| 轮 | 范围 | 产物 | verdict | 必修项与处理 |
|---|---|---|---|---|
| R1 | L1 pi-mailbox | `lanes/L1-mailbox-addressing/` | ACCEPT-WITH-NITS | P1 `--to ","` 静默退全广播 ⇒ W1b 修（T13/T14）；P2 `--all/--to` 顺序、标签 64/65、`.mailbox-target` 64KiB、新增写方×旧读方用例 ⇒ 全修（T15/L3/L4/R12） |
| R2 | L2 交接入口唯一 | `lanes/L2-handoff-single-owner/` | ACCEPT-WITH-NITS | alias 成功路径双写 `renew-requested` ⇒ 父会话直修（`switch.ts` 删除该块 + 测试改 `doesNotMatch`）；CHANGELOG/README 缺口 ⇒ 已补 |
| R3 | L3 会话级等待件 | `lanes/L3-session-scoped-state/` | OK with notes | **P1-1** `referencedJobIds` 只认裸数组 ⇒ 会删活 job 目录（假超时/丢日志）；**P1-2** `off` 保留的 shared 句柄未撤，仍叫醒已收工会话且文案撒谎；P2-1 v1 bg 无归属永久 `isOwnJob`；P2-2 外来 settled 条目无归宿；P2-3 legacy 审计去重键过粗 ⇒ 派 W3b 全修 |
| R3′ | 同上，复审修复项 | 本文件 | ACCEPT-WITH-NITS | P1-1/P1-2/P2 全 PASS（自造夹具实测 v1/v2 两形状 `pruned=0`、off 后 0 wake、on 重武装、new 补发恰 1 条）；两条 NIT 见下 |
| R3″ | 复审 timer 收件闸（L0 直改的 NIT-2 修复） | — | 待回 | 见下 |

## R3 的 NIT 处置

1. **bg 非数字索引文件名不再贡献引用**（`bg/store.ts` 的 `Number.isFinite(pid)` 收窄）：判为**不改**。生产里索引文件名恒为 `<pid>.json`，非数字名只能来自人工/脏文件，而那种文件本来就不是该 pid 的索引；旧代码「解析任意 `*.json`」反而更容易把垃圾当引用。已在代码注释里写明口径（若 reviewer 认为必须兼容，后续加 `*.json.<n>.bak` 白名单即可）。
2. **`off → reload`（同 sessionId）把 shared 计时器重新武装**：真不对称（bg 有 `receiving()` 闸、timer 没有）。**已修**（L0 直改，因此另请 R3″ 复核，不算自报）：`createTimerUnit(..., receiving)`，`reconcile()` 在 `!receiving()` 时清句柄并 return；入口传 `keepAlive===true`；新增用例 ㉑（off→reload 0 wake、条目留盘、`on` 后唤醒且回收），并做了阴性控制（去闸 ⇒ ㉑ fail 1；恢复 ⇒ 24/24）。

## 行为级阴性控制（复核时实跑，不只看用例名）

- L1：同 cwd 两活会话（含本会话祖先进程）+ `-C` ⇒ 旧脚本 rc 0 落 1 件 / 新脚本 rc 3 落 0 件。
- L3：`timers/<pid>.json` 条目 `sessionId:"old"` + `reason:"new"`（无 `parentSession`）⇒ 0 唤醒、条目仍在；同场景 `reload` ⇒ 必须唤醒。
- L3：把 11 个源文件换回基线跑新 12 例 ⇒ pass 2 / fail 10（#1/#6/#7/#9/#12 全红）。
- L2：`grep -rn getContextUsage pi-agent-handoff/{src,extensions}` = 0；enum 断言读的是注册 schema 对象。

## 已知未做（下一批）

已提交并推两远端（`origin/main` + `ustc/main` = `b468727`）：
`353098c` mailbox 可寻址身份 / `eb92eaa` handoff 收机械 brief / `6e8be35` auto 入口唯一+会话归属 / `b468727` 台账+registry。
收口闸：`tools/verify.sh --tests` = **5 PASS / 0 FAIL / 0 SKIP**。

- ~~L4 加法：注册面/职责矩阵机检脚本~~ **已做（本轮，只加法不删重复）**：真源 `.pi/responsibility/registration.tsv`
  （76 行 / 13 包，含 2 个 `status=no-surface` 包）＋ `scripts/check-registration-matrix.mjs`
  （`--check` 双向差集 / `--write` 重生成 / 三态 0-1-77）。实测：
  `node scripts/check-registration-matrix.mjs --check` ⇒ rc=0；`bash scripts/check-registration-matrix-selftest.sh`
  ⇒ `negative control ok`（台账删一行/源码多一个 tool 都 exit 1 并点到 `file:line`；台账缺失 exit 77 SKIP）；
  `tools/verify.sh` 已接成第 4 腿（5→6 腿）。口径见 `lanes/L4-responsibility-matrix/DRAFT.md` §4。
- L4 加法剩下的部分：kit 叶子（`inChildProcess`/`bootMarker`/`sessionIdentity`/`deliverAsOf`）+ 删重复（≈172 行）另起一拍。
  草案：`lanes/L4-responsibility-matrix/DRAFT.md`（已列 top3 删除对象）。
- P6：删 `auto_switch` 的 deprecated alias（需 `handoff-deprecated-alias` 14 天零命中）。
- 版本号/发布：三个包行为已变但 `package.json` 未升版（registry 只改了用例数与摘要，npm 段仍指已发布版）；
  发布前还要跑 `pi-mailbox` 对外契约升级说明 + `npm-pub` 一键发布。
- 上位风控：本轮动过的 `-C` 语义是 breaking，存量脚本（hg-stability/automation 里的 mailbox-send 调用）需扫一遍改用 `--to/--pid/--session-id`。
