# REPORT — 第 7 轮审计整改收口（2026-12-08）

依据：`.pi/plans/archive-and-design-audit-20261208/REPORT.md`。用户裁定：npm 退役 **unpublish**（不能才 deprecate）、其余按推荐、发布前**过滤隐私 + 通用格式**、`pi-undo` 改名 **`pi-undo-stack`**、派子代理完成。

## 0. 门读数（L0 复跑）

| 门 | 读数 |
|---|---|
| 本轮整改门 | `bash .pi/plans/archive-and-design-remediation-20261208/gate.sh --lane all` → **pass=45 fail=0 skip=0** rc=0 |
| 第 6 轮门（回归） | `bash .pi/plans/plugin-audit-20261208/gate.sh --lane all --fast` → **pass=48 fail=0 skip=13** rc=0 |
| monorepo 门 | `pass=25 fail=0 skip=6` rc=0 |
| 契约门 | `pass=20 fail=0` |
| 待发布面自检 | `python3 build.py --check` → `无漂移` |

## 1. npm 退役（D-2）

- `pi-session-lock` 6/6、`pi-session-follow` 4/4 版本**全部 `deprecated`**（registry 直读复核）。文案：`retired 2026-12-07: replaced by pi-session-integrity (npm i pi-session-integrity)`。
- **unpublish 被 npm 政策挡住**：`403 Granular access tokens that bypass two-factor authentication may not perform this action`。同一 token deprecate 成功 ⇒ 有写权，缺「不带 2FA bypass 的凭据 + OTP」。
- **教训已进技能**：纯 `npm unpublish` 会 **PUT 404 但退出码 0（假成功）** ⇒ 判成败只能读 registry。已写进 `pi-extension-dev/SKILL.md` §5 与 `references/publish-and-audit.md`。
- 待用户：新建不勾 bypass 2FA 的 granular token + `--otp`，可删 `pi-session-lock@0.7.2`（其余版本已过 72h）。

## 2. 归档 banner（D-1，已完成）

`pi-session-lock`（commit `dd3d4f7`）/ `pi-session-follow`（`b3e82ba`）：unarchive → 改 banner（目录 `X/` 已于 2026-12-07 删除 `d02eb62`、功能由 `pi-session-integrity` 取代、npm 全部版本已 deprecated）→ 再 archive。`archived=true` 复核通过。

## 3. 四包真发 + 两个缺失依赖（D-3，已完成）

| 顺序 | 包 | 结果 |
|---|---|---|
| 1 | `pi-plugin-kit@0.1.0` | 首发 ✓（`pi-auto`/`pi-session-integrity` 的精确 pin，不发则干净机 404） |
| 2 | `mcp-stdio-server@0.1.0` | 首发 ✓（`pi-wechat-gateway@0.5.0` 的精确 pin） |
| 3 | `pi-mailbox@0.6.2` | ✓ |
| 4 | `pi-session-integrity@0.5.0` | ✓ |
| 5 | `pi-auto-unattended@2.0.0` | ✓ |
| 6 | `pi-wechat-gateway@0.5.0` | ✓ |

**端到端验收（不信退出码）**：干净目录 `npm i pi-auto-unattended@2.0.0 pi-wechat-gateway@0.5.0 pi-session-integrity@0.5.0 pi-mailbox@0.6.2` → 434 包装成功，六个包版本逐一核对正确，`mcp-stdio-server` / `pi-plugin-kit` 被正确解析为传递依赖。

发布前过滤（`publish-prep` lane）：新增 `scripts/prepublish-scan.mjs`（按真实 `npm pack --dry-run --json` 清单扫；block/advisory 两档；`--strict`/`--json`）。唯一真隐私项 = wechat README 的 `/home/xuqianhui` → `<home>/my-project`。4 包 pack 清单里 `/home/`、`.env`、`node_modules` 命中 0；`repository` 全部指向 monorepo（带 `directory`）。

## 4. 其余 P1/P2

| 项 | 状态 | 证据 |
|---|---|---|
| P1-1 CI matrix 死腿 | 修 | matrix ↔ workspaces 双向差集空（gate A 机检） |
| P1-2 release.sh 死清单 | 修 | `ALL_PKGS` 12 条 + kit/mcp 序；dry 模式在脏树上带 `MONOREPO_ALLOW_DIRTY=1` 可跑（`--publish` 仍要求干净树） |
| P1-4 write-guard `not_read` | 修 | `notReadOn` 改 `readGatesApply`；+1 例（71→72）；README 数字同步 |
| P1-5 已装单元退役键 | 修 | `PI_WECHAT_DELIVER` 已删 + `daemon-reload`，`is-active=active`，未 restart |
| P1-6 hub 投递偏离契约 | 修 | 改用 `pi-mailbox/contract`；`~` 展开；`expiresAt = now+10min`；hub 用例 33 passed；CHANGELOG 已记 |
| P1-7 技能写反 | 修 | 「先 unpublish，不能才 deprecate」+ 两条实测坑 |
| P2 原子写 4 份 → 1 份 | 修 | pi-auto 两处 + `si/src/paths.mjs` 迁入 kit（kit 新增 `mode` 选项）；白名单只剩 `pi-mailbox/src/contract.mjs`（对外契约第二真源）；第 6 轮门 kit lane 转绿 |
| P2 pid 判活 4 份 | 修 | pi-auto 两处 → `kit.pidAlive`；`si/src/proc.mjs` 改委托 kit（原先「读不到 `/proc` 即死」会把别人的活进程判死 ⇒ 误接管），kit 侧 `EACCES/EPERM ⇒ 活` |
| P2 `/auto on` 行为不一致 | 修 | 命令分支补 `wakeIdleNow` + 文案统一，+4 例 |
| P2 `OWNER_VERSION` 只写不校验 | 修 | 读侧校验 + 2 例 |
| P2 `pi-undo` 命名 | 修 | registry/README 写实 `pi-undo-stack`（目录名仍 `pi-undo`），三种 `pi-plugins path` 均命中 |
| P2 文档/SSOT 漂移 | 修 | 退役复用方引用清理、write-guard 用例数、kit 摘要按实测重写；`build.py --check` 无漂移 |

**仍需另开小 lane（未做，已记 LANE.md）**：`pi-wechat-gateway` 的 `writeStateJson`（0700/0600）尚未迁 kit（kit 现在支持 `mode`，可做）；`web-search@0.3.1` 本地已加 `mcp-stdio-server` 依赖但 npm 上 0.3.1 没有 ⇒ 重发须抬 0.3.2；`session-guard.ts` 仍 800 行。

## 5. D-4 公开源码（public-plan，未执行）

结论：**推荐 B = 保持 monorepo private + 用干净快照导出公开仓**，不做全历史 `filter-repo`。

- 零凭据进仓：全 315 commit 内容面 `ghp_/npm_/sk-/PRIVATE KEY/AKIA` = 0 命中；`~/.npmrc` 的 `_authToken` 从未进仓。
- 隐私面集中在**工作流产物**：`.pi/plans` 169 文件/1.0 MB（88 个含 `/home/xuqianhui` 或 `~/pi-plugins`、13 个含 hub 路径）、`sessions.md` 258 行私有会话标题、`registry.tsv` 13 条本机路径、`archive/systemd/*` 含 `127.0.0.1:7890`。
- 历史面比 HEAD 更大：840 vs 427 路径，459 条已删路径仍在历史，48 commit 动过 `.pi/plans` ⇒ filter-repo 会改全部 315 hash + 20 tag，且 `ci.yml` 直接跑 `.pi/plans/*/gate.sh`（含 `$HOME/pi-hub-suite`）⇒ 方案 A 必须同时改 CI 并把 gate 迁私有仓。
- 待用户裁定：公开形态（单 monorepo 公开仓 vs 12 个 per-package 仓）、`docs/demo.png` 6 张是否公开（像素内容未核）、`pi-undo-stack` 旧公开仓是否改指新仓。

## 6. 过程事故与判据修复（诚实记录）

1. `npm unpublish` 假成功（退出码 0 / PUT 404）——已把「读 registry 判成败」写进技能。
2. `publish-surface` lane 曾误跑 `python3 build.py --help`（该脚本不吃 `--help`，直接进写模式）改了 `sessions.md`，已 `git checkout --` 复原；L0 事后 `git status` 复核干净。
3. 本轮 L0 自己修掉 3 处**假绿判据**：`~/.pi/agent` 阻塞项（publish-scan）、`deprecate 而不是 unpublish` 字面量（反引号排版导致 grep 0 命中）、hub `grep expiresAt`（删字段仍绿）。gate 里都留了「为什么这样判」的注释。
4. 子代理实测出的两处弱判据（kit tmp pid 命中注释、`/auto on` 计数由定义凑满）已改成「非注释行 + 命令分支必须有调用点」。
