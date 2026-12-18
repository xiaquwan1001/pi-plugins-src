# L0 收口记录（r13）

日期 2026-12-11 · 基线 `f082bb4` · 单提交（本文件随提交入库）

## 读数（提交前实测）

| 门 | 读数 |
|---|---|
| `.pi/plans/plugin-repair-r13/gate.sh` | `SUMMARY pass=12 skip=0 fail=0`（A1/A2/A3 静态 + 9 条逐包自测） |
| `bash tools/verify.sh --tests` | `pass=6 skip=0 fail=0 mode=full`（contract 28 / release-face 17 / prepublish block=0 / registration rows=76 / typecheck / release-face --tests 13 包） |
| 逐包用例 | kit 35→41 · mailbox 119→124 · reload-queue 18→19 · pi-auto 140 · handoff 122(+1 skip) |
| 注册面 selftest | `negative control ok`（基线/删行/多 tool/变量展不开/可解析/非裸标识符/台账缺失 七条） |

## L0 在 reviewer 之后做的改动（审的是 worker 产物，这部分由 L0 自证）

1. 消费方 CHANGELOG ×6（pi-auto 3.2.1 / reload-queue 0.1.5 / handoff 0.10.1 / file-write-guard 0.4.2 /
   session-integrity 0.5.5 / wechat-gateway 0.8.3）；mailbox 的 `## Unreleased` 段保留（0.10.1 发布时挪）。
2. 7 个消费方 repin `pi-plugin-kit: 0.5.0`（reviewer P2-5：只 repin 4 个会留下两份 kit），各抬 patch。
3. `package-lock.json` 一次 `npm install`：`git diff --stat` = 24/15 行，只含版本与 pin。
4. `registry.tsv`：7 行版本/活跃说明 + 3 个用例数（kit 41 / mailbox 124 / reload 19）+ pi-auto 去掉「未提交」。
   `pi-plugins refresh` 重建 `README.md` / `sessions.md`。
5. reviewer P2 处置：
   - P2-1/P2-3 **文档化接受**：`rotateLogUnique` 同 pid 二次轮转会覆盖自己上一代 ⇒ kit 注释 + README 写明
     「同 pid 只留最近一代、跨进程不互覆盖」；（不改成 `.<pid>.<序号>`：两个调用点都是「过阈值就断代」的旁路）。
   - P2-2 **已修**：`registerTool(makeTool())` / `registerTool(reg.tool)` 等非裸标识符形状进 `unresolved`；
     selftest 新增控制 3c（沙盒实测 rc=1 并点到两条 `file:line`；仓内 rc=0 rows=76）。
   - P2-4 接受（现网 `audit.log.1` 会被下次轮转清掉；要留证据需人工先归档）。
   - P2-6 首轮 flake 未复现：收口时 gate 连跑 + verify --tests 均绿。

## 遗留（不属本批）

- 发布：kit 0.5.0 先发，再 7 个消费方（mailbox 0.10.1 / handoff 0.10.1 / auto 3.2.1 / reload 0.1.5 /
  file-write-guard 0.4.2 / session-integrity 0.5.5 / wechat-gateway 0.8.3）。
- A6 删 `auto_switch({action:"handoff"})` alias：2026-12-25 后按零命中取。
- mailbox `src/log.mjs` 轮转去重：判为不做（契约出口零 kit 依赖）。

## 发布落地（2026-12-11 15:42Z）

- `release.sh --publish --push-tags` = `published=8 skipped=5 fail=0`；其中 2 包回了 npm 异步 `202`
  （`pi-auto-unattended@3.2.1` / `pi-wechat-gateway@0.8.3`），脚本的 tag 步只在「registry 可见」后才打 ⇒ 当时 0 tag。
- `release-tail.sh`（本目录）等落地后补 tag：8 包全部 `tarball=200 且 dist-tags.latest=版本号`（`LIVE` ×8），
  8 个 annotated tag 打到 `80129b0`，已推 `origin` 与 `ustc`（`git ls-remote --tags` 各命中 8 条）。
- 若有下一批：`release.sh` 的 tag 逻辑建议改成「发布成功即打 tag，registry 可见只做 WARN 复核」，
  避免异步发布把 tag 静默吞掉（本次是手工补的）。
- **2026-12-11 16:5x 已改**（收尾批）：`release.sh` = publish 成功即打 tag；SKIP（版本已在 registry）时幂等补 tag
  并对「tag 已存在但不在 HEAD」报 WARN；registry 可见性改成逐包事后复核、只出 WARN。
  自测：dry-run 不产生 tag（`git status` 干净 + `git tag` 无新增）；`--publish` 对已发布版本走 SKIP+补 tag 分支。

## 收尾批（2026-12-11 17:0x，L0 直做）

| 项 | 处置 | 读数 |
|---|---|---|
| `release.sh` tag 逻辑 | publish 成功即打 tag；SKIP 补 tag；registry 可见性只做事后 WARN | 见上；dry-run 无 tag，`--publish` 对已发布版本走 SKIP+补 tag（`rc=77` 诚实三态） |
| `proj-audit --check` | 3 条一次清：`upstream-handoff/gate.sh` cd 改仓根（gate-cwd FAIL）、`npm-retire-deps-chain.sh` curl 加 `--max-time`、`scripts/README.md` 点名未跟踪的 `private-patterns.local.mjs` | `FAIL=0 WARN=0 INFO=32`，已 `--reset-check-baseline` 冻结存量（0 条） |
| 跨仓：pi-hub 依赖卫生 | `pi-hub` 提交 `a7e144e`（`pi-mailbox ^0.10.1` / `pi-session-integrity ^0.5.6` + registry 解析的 `package-lock.json` + gate 边界 + README §依赖 的 symlink 口径）；tag `v0.26.2` → CI success → Release `pi-hub-server-0.26.2.tgz`（531 900 B，sha256 `68624000…`）；`npm-pub publish` ⇒ `latest=0.26.2` | 改动前后 `hub-gaps gate --all` 均 PASS |
| 跨会话通报 | `mailbox-send --pid 1230097 --follow-up --id pi-plugins-r13-close-20261211`：告知 hub 侧改动（`a7e144e` 勿冲突）、未触碰 pi-hub-android 工作树、租约已释放 | 投递成功（`inbox/1230097/…`） |
| 过期设备租约 | `dev-lease status` 的 `pi-hub-suite:r12-input`（pid 2757248 已无进程）⇒ `dev-lease release` | `shipcheck` 的 `dev-leak` WARN 消失，全绿 |

收尾读数：`bash tools/verify.sh --tests` = 6 PASS / 0 FAIL / 0 SKIP；`shipcheck .` = `FAIL=0 WARN=0 SKIP=0` 全绿；
13 个包 npm `latest` 全部 = 本仓版本号（LIVE×13）；`git` 两远端（`origin` + `ustc`）均同步。

**仍未做（有闸，不是漏项）**：A6/B3 删 `auto_switch({action:"handoff"})` alias —— 开闸条件为 2026-12-25 之后且
`grep -c handoff-deprecated-alias ~/.pi/agent/state/auto/audit.log` = 0（今日实测 = 0，日期未到）。
