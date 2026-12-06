# SUMMARY — 自研插件「原生能力替代 / 薄封装」整改（2026-12-06）

依据：本会话审计结论（15 个在册插件 × pi 1.8.0 原生 API × pi-subagents 0.90.0）
计划：`PLAN.md`；门禁：`gate.sh`（0 过 / 1 挂 / 77 SKIP）

## 结果

| 项 | 前 | 后 |
|---|---|---|
| `settings.json` packages | 11 | **8** |
| 加载面里的退役插件 | 4（firefox-browser-prompt / pi-review-chain / pi-sub-view / pi-session-fork） | **0** |
| 新增原生资产 | — | 2 skills（`firefox-browser`、`review-chain`）+ 1 file-backed workflow（`workflows/review-chain.js`） |
| 退役 tag | — | `legacy-subview-1.1.0`、`legacy-fork-0.1.0` |
| gate | — | **43 PASS / 0 FAIL / 3 SKIP** |

## lane 交付与提交

| lane | 结果 | commit |
|---|---|---|
| L1 browser-skill | 40 行扩展 → 原生 skill（含 references 按需加载；顺带修正过期 browserfetch 路径） | `c16dedd` |
| L2 review-chain-workflow | 216 行扩展 + npm 包面 → file-backed workflow + skill；真机 e2e 5/5 PASS | `eb19c37` |
| L3 subview-retire | 退役 + 指向原生 `/subagents-fleet`；代码/tag 保留 | `7ad087f` + tag |
| L4 fork-absorb | `forkSessionWithReplay` 并入 `pi-session-lock/lib/fork.mjs`；`/fork-session` 退役 | lock `15fc6c7` / fork `b0999a1` + tag |
| L5 ssot-wiring | settings 摘 3 条、registry 4 行标退役、README 新增「已退役」段、skills-index/goose-sync/docs-health 全绿 | 父会话（`~/.pi/agent` 与 `pi-plugins` 根均非本批 git 仓；`~/.pi/agent` 已有大量待提交历史，未擅自提交） |

## 运行时证据

1. **L2 真机 e2e**：`ROUNDS=1 bash scripts/e2e.sh` → `rc=0`，`{"verdict":"fixed","round":1,"fixed":3}`；worker 真把 `total()` 改成 null-safe、补了测试；reviewer 未改仓库。日志 `/tmp/L2-e2e.log`。
2. **`subagent({action:"validate"})`** → `{"ok":true,"errors":[]}`（promise 链 + 顶层 `return runs.run(...)` 被上游接受）。
3. **启动实测**：settings 摘除后 `pi -p --no-session "只回复 OK"` → `OK`，`rc=0`（两个 pi-auto 托管会话不受影响）。
4. **门禁自证**：L3/L4 两条 FAIL 均为 gate 自身缺陷（rg 尊重 ignore；extensions/ 下应为 `../lib`），由 L0 修正后复跑通过——不是放宽判据。

## SKIP（需人工 / 后续）

1. TUI 冒烟：`/subagents-fleet` → `↑↓` 选、`x` 展开、`s` steer、`D` 停止、`Esc` 关闭。
2. 新会话技能注入：confirm `firefox-browser` / `review-chain` 的 description 常驻、正文仅按需 read。
3. `test/auto-fork.test.mjs`（真机自动 fork）：需真实 `pi` + `PI_SESSION_LOCK_CONFLICT=fork` 双写者场景。
4. npm 发布（`pi-session-lock@0.7.1`、`pi-review-chain@0.2.0` 若仍发布、退役包的 `deprecate` 文案）——按计划留给人。

## 回滚

`sessions` 之外全部改动都在各自 git 仓，`git revert <commit>` + 恢复 `settings.json.bak-20261206-native-remediation` 即可；退役仓与 tag 未删除。

## 发布与归档（2026-12-06 收尾）

| 对象 | npm | GitHub |
|---|---|---|
| `pi-session-follow` | **0.1.0 已发布**（`latest`，lock 的依赖） | 无远端仓（未建） |
| `pi-session-lock` | **0.7.1 已发布**（`latest`；`npm i` 实测带出 follow 0.1.0，模块可 import） | 已推 `main` + tag `v0.7.1` |
| `pi-review-chain` | ≤0.1.1 已 **deprecate**；0.2.0 不发布（`private: true`） | **保留**（`workflows/review-chain.js` 仍是活资产），已推 `master` + tag `v0.2.0` |
| `pi-firefox-browser-prompt` | 0.0.0-stage/0.2.0 已 **deprecate** | **已 archive**；已推 `main` + tag `v0.2.1` |
| `pi-sub-view` | 0.4.0/0.5.0/0.6.0 已 **deprecate** | **已 archive**；已推 `main` + tag `legacy-subview-1.1.0` |
| `pi-session-fork` | 从未发布（无需处理） | 无远端仓（从未创建） |

口径说明：npm 侧用 **deprecate** 而不是 unpublish——已发布版本删掉会打断现有安装与 lockfile，deprecate 在 `npm i` 时直接显示退役原因与替代；GitHub 侧用 **archive**（只读冻结）而不是 delete，tag/历史都留着。若要硬删（unpublish/delete repo），需要你明确点名。

## 彻底删除（2026-12-06，用户决定：实验性质，不留备份）

| 对象 | 本地目录 | GitHub | npm |
|---|---|---|---|
| firefox-browser-prompt | 已删 | 仓已删（API 404） | **未能删**：granular token 被 npm 2FA 策略禁止 unpublish（403） |
| pi-sub-view | 已删 | 仓已删（API 404） | 同上 |
| pi-session-fork | 已删 | 无远端仓 | 未发布 |
| pi-review-chain | 已删（活资产先搬迁） | 仓已删（API 404） | 同上 |

- **搬迁证据**：`workflows/review-chain.js` → `~/.pi/agent/skills/software-development/review-chain/scripts/review-chain.js`；9 条单测通过；`subagent({action:"validate"})` = `ok:true`；从新路径真跑 e2e 链路 `verdict=fixed / fixed=3`、worker 改了源码、补了测试（“null-safe”那条断言依赖具体写法，一次跑成显式 throw 守卫，属夹具脆弱，不影响搬迁）。
- **registry**：4 行已删；`archive/README.md` 记最后 commit/tag；`pi-plugins refresh` 后 README 不再出现。
- **gate 调整**：已删目录的 lane 改判 SKIP（保留 skill / native-evidence 检查），L5 接受「registry 行不存在」。
- **npm 待办（人工门）**：需要带 2FA/OTP 的登录态才能删包。现状态是 **deprecated + latest 仍在**；装包时 `npm i` 会显示退役原因。命令（需交互 OTP）：
  ```bash
  npm login                      # 或用支持 OTP 的 token
  npm unpublish pi-sub-view --force --otp=<code>
  npm unpublish pi-firefox-browser-prompt --force --otp=<code>
  npm unpublish pi-review-chain --force --otp=<code>
  ```
  必须在各自**最后一次发布后 72 小时内**执行（本批时间窗约剩 20h），过期只能找 npm support。
