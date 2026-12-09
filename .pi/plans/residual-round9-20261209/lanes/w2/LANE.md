# lane w2 — 残留 2「两个投递者」现役生产者取证（只读）

## ① 边界
- **只读**：可读任意文件；可跑只读命令（`grep`/`python3`/`node` 读日志）。
- **只写** `lanes/w2/FINDINGS.md`（≤120 行）。不 commit、不改任何仓内文件、不投 mailbox、不 `/reload`。
- 外部命令一律套 `timeout -k`。

## ② 背景（已定，不重新论证）
第 8 轮残留 2：`delivered.log` 的重复投递分两类成因 —— ①同一邮箱件被重投（已由 0.8.0 的认领 pid +
台账修掉）；②「两个投递者各投一次」（真数据 1 次：pid 1597104 会话里「第 1 次」3 条，`delivered.log` 仅 2 条）。
调查报告 `.pi/plans/mailbox-duplicate-20261209/lanes/inv/REPORT.md` §1 形态 (c)、§3.2 给了锚点。
**未知的是：那条「进程内/外部第二投递者」现在还有没有生产者。** pi-auto 2.0（2026-12-07）起不再写信箱，
boot-agents 的旧 `nudge.sh` 已退役 —— 若确实没有现役生产者，这条残留应当**结案**而不是写代码。

## ③ 必答问题（每条给命令 + 读数）
1. **现役信箱写方盘点**：`~/.config/systemd/user/**`、`~/.pi/agent/bin/**`、`~/.pi/boot-agents/**`、
   `~/pi-hub-suite/pi-hub/src/**`（attached 转发）、`pi-wechat-gateway`、crontab、以及
   `~/.pi/agent/state/**` 里会被自动化执行的脚本。谁在调 `mailbox-send` / `writeMessage` /
   直接写 `inbox/<pid>/*.json`？各自投什么文本（能否与 pi-auto 的 `【pi-auto 轻推】` /
   `【pi-auto 后台命令结束】` 逐字相同）？
2. **近 30 天真数据**：`~/.pi/agent/mailbox/logs/delivered.log` 按 (pid, sha12/text 前 200) 找 <10 min 的重复对，
   逐对判定形态（同一 file 重投 / 两份文件 / 只有一条但会话里有两条）。用 `file` 与 `claimedPid` 字段。
   与 `~/.pi/agent/sessions/**` 的 jsonl 对账（只读；旧脚本 `inv/repro/` 里有可复用件）。
3. **12-05 / 12-07 那 4 对 pi-auto 逐字重复**：从 jsonl 的 message id/timestamp 反查当时的写方；
   确认「第三条不在 delivered.log」的那条到底来自哪个进程（会话文件里通常有 extension 事件或 audit 痕迹）。
4. **结论**：二选一 ——
   - **无现役生产者**（退役时间 + 证据）⇒ 建议残留 2 结案，并指出 0.8.0 的 `file`/`claimedPid`
     已能在下次复发时一眼定性；给出「下次复发时该看哪 3 行日志」的判据。
   - **有现役生产者** ⇒ 指出 `file:line` 与它投的文本，给 ≤15 行的 seam 方案（谁写 marker、谁读、TTL），
     并说明为什么不能只靠 mailbox 侧改（`delivery.ts` 正被 w1 占用，L0 决定顺序）。

## ④ 验收
- `bash .pi/plans/residual-round9-20261209/gate.sh --lane w2` → fail=0。
- 每个数字能指回一条命令；推断必须写「未验证」。

## ⑤ 交付
FINDINGS.md：一页数字表 + 形态判定表 + 结论段（≤10 行）+ 复跑命令块。回报 L0 ≤20 行。
