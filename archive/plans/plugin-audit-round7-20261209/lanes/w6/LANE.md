# w6 lane — 发布面门 × registry × CI × 生成物（2026-12-09）
**结论**：A4-F3/F5/F11/F14/F15 + 基线快照同步全部落地；`--lane w6`（不加 `--fast`）pass=16 fail=0。未 bump 版本、未 commit、未 `npm install`，未碰任何包源码/package.json。
**改了什么**
- 新建 `scripts/check-release-face.sh`（三态 0/1/77，与 gate-lib 一致）：`--offline`（默认）= registry 第 4 列 legacy 软链 `readlink -f` 必须指向第 3 列 + 第 6 列 `systemd user:` 单元 `systemctl --user cat`（无总线诚实 SKIP）+ 第 6 列 `npm:` ↔ package.json（三种形态同 C25）；`--tests` = 逐包 `npm test` 的 `ℹ tests` ↔ registry「用例 N」；`--verify-snapshot` = 按 export 脚本的 PKGS 拉 public 快照 raw package.json 比 version（无网 SKIP 不 FAIL）。
- `monorepo-20261206/gate.sh`：`INSTALLED` 改为现读 registry 第 6 列 `settings.json:` 段的 basename（**9 条**，此前写死 6 条），文案按计数生成；解析为空即 FAIL（fail-closed）。
- 基线快照 3 个由红转绿：handoff / context-meter 的 peer `>=1.0.0`→`>=1.8.0`；web-search 的 `files`+CHANGELOG.md、+`dependencies["pi-plugin-kit"]=0.2.0`、engines `>=22.19.0`、删 `pi-ai` peer；理由逐条写进 `pkgjson-expected/README.md`。无第 4 个红。
- `registry.tsv`：handoff 补 `npm:pi-agent-handoff@0.4.1`、reload-queue 补 `npm:pi-reload-queue（未发布）`、write-guard 段分隔符全角 `；`→`;`（C25 与发布面门按 `; ` 切，全角会整行漏检）、12 行全部写「用例 N（+M skip）」并逐一对齐实测。
- `build.py`：新增 `UNREGISTERED_WHITELIST` + `looks_like_package()`（含 package.json 或 extensions/ 才报警），README「未登记在册的条目」从 17 行噪声降到 0 行。
- `ci.yml` contract job 加 `check-release-face.sh --offline` 与本批 `gate.sh --lane all --fast`，且紧排在三处 `.pi/plans` 门之后（否则打断 export 脚本的按块剥除）；archive 门删掉「pi-auto 无 renameSync」假红（命中 boot INBOX 认领 rename，成对形状判据在 plugin-audit-20261208 kit lane）。
**门读数**
- `gate.sh --lane w6` 全量 → **pass=16 fail=0 skip=0**；`--lane all --fast` → pass=72 fail=0 skip=13。
- `monorepo gate --fast` → pass=25 fail=1 skip=5，唯一红是 `D:clean`（本批未提交）；`archive gate --lane all --fast` → fail **2→1**；`build.py --check` 无漂移；`docs-health --brief` 0 FAIL；contract-check pass=27 fail=0（C25 现在看见 11 个 npm 段）。
- `check-release-face.sh`：`--offline` rc=0 pass=16 fail=0；`--tests` pass=12 fail=0；`--verify-snapshot` 12 个包 version 与快照一致（写这份时本机能连 raw）。
**阴性控制**（均可复跑）
1. registry 写 `npm:pi-mailbox@0.7.0` → `A:npm:pi-mailbox` FAIL；2. mailbox 用例写 63 → `S:test:pi-mailbox` FAIL（实测 66）；3. PATH 塞假 `systemctl`（回 Failed to connect to bus）→ `A:systemd` SKIP 不 FAIL；4. `GATE_SETTINGS` 只含 mailbox → 8 条 `B:settings:*` FAIL；5. 临时建 `zz-negative-control/package.json` → `build.py --check` rc=1 且 README 列出它；6. 重跑 export 的 CI 剥除逻辑 → 三个 `.pi/plans` step 删净、`check-release-face` 保留。
**残留**
- archive 门剩下的 pi-undo 红是**判据假红**（该正则不认「（本地 X 未发布）」形态；C25 与本门都认），不在本 lane 工单内，未动。
- 口径更正：工单混用两种计数（web-search 49+1skip 是总数、wechat 86+1skip 是绿数）。本 lane 统一为 `用例 N` = `ℹ tests`、skip 单列且只作上界 ⇒ wechat 记 **87（+1 skip）**、web-search 记 **49（+1 skip）**。
- 公开快照仓没有 registry.tsv ⇒ `--offline` 全是诚实 SKIP，`finish` 退 77（与 contract-check 在快照里同形）；快照仓 CI 是否接受 77 属 export/CI 面，未在本 lane 处理。
- `pi-session-integrity/README.md` 的「27 项」仍是旧数（实测 43）；包 README 不在本 lane 边界，留给包侧 lane。
