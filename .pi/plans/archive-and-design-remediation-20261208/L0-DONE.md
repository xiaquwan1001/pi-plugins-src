# L0 已执行（2026-12-08，第 7 轮整改）

## D-2 npm 退役：unpublish 被 npm 策略挡住 → 全部走 deprecate

| 包 | 版本 | 结果 | 复核 |
|---|---|---|---|
| pi-session-lock | 0.0.0-stage / 0.3.1 / 0.5.0 / 0.6.0 / 0.7.1 / 0.7.2 | **全部 deprecated** | `curl registry.npmjs.org/pi-session-lock` → `6/6` 有 `deprecated` 字段，latest 仍 0.7.2 |
| pi-session-follow | 0.0.0-stage / 0.1.0 / 0.1.1 / 0.1.2 | **全部 deprecated** | 同上 `4/4` |

deprecated 文案：`retired 2026-12-07: replaced by pi-session-integrity (npm i pi-session-integrity)`。

**为什么没 unpublish（不是权限不足，是 npm 政策）**：
- `npm unpublish …`（`~/.npmrc` 的 token）→ `PUT 404` 但**退出码 0**（假成功），`~/.npm/_logs/2026-12-08T07_15_04_139Z-debug-0.log:18`。
- `npm-pub unpublish …`（keyring token，与 `.npmrc` 同一枚）→ `PUT 403`：`Granular access tokens that bypass two-factor authentication may not perform this action`（`2026-12-08T07_18_16_795Z-debug-0.log:19`）。
- 同一枚 token 的 **deprecate 成功** ⇒ token 有写权，缺的是「不带 2FA bypass 的凭据 + OTP」。
- **判据教训（写进技能）**：判 unpublish 成败只能读 registry（`curl https://registry.npmjs.org/<pkg>` 看 `versions`），不能看 npm 退出码。

**要做真 unpublish 需要用户（已过 0.5.0 窗口，剩 0.7.2 到 2026-12-09T13:20Z）**：
1. npmjs.com → Access Tokens → 新建 granular token，**不要**勾 "bypass 2FA"，只给这两包的 read+write；
2. `npm login` 后 `npm unpublish pi-session-lock@0.7.2 --otp=<6位>`（旧版本已过 72h，永久保留）。

## D-1 归档 banner 修正（远端写，已完成）

`pi-session-lock` / `pi-session-follow`：`archived=false` → 改 README banner → `archived=true`。

- 新 banner 内容：目录 `X/` **已于 2026-12-07 删除（`d02eb62`）**，功能由 `pi-session-integrity` 取代，本仓只是历史快照；npm 包全部版本已 `deprecated`。
- 复核：`gh api repos/xiaquwan1001/pi-session-lock --jq .archived` = `true`；README 第 3 行含「该目录已于 2026-12-07 删除」。
- commit：`pi-session-lock` `dd3d4f7`、`pi-session-follow` `b3e82ba`。

## 待办（在 lane 或用户手上）

- D-3 四包真发：`publish-prep` 先过滤隐私/改 repository/收窄 files，L0 复核后 `npm-pub publish`。
- D-4 monorepo 转 public：`public-plan` 出过滤方案（不执行）。
- 其余 P1/P2：`ci-infra` / `code-fix` / `registry-docs` / `hub-seam` 四条 lane。
