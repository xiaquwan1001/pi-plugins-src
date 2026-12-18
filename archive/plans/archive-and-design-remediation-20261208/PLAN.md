# PLAN — 第 7 轮审计整改（2026-12-08）

依据：`.pi/plans/archive-and-design-audit-20261208/REPORT.md`（P1×7 / P2 若干 / Q1–Q4）。
用户裁定（2026-12-08）：
1. npm 退役 **unpublish**（不能才 deprecate）；
2. 其余（banner / registry 4 行 / hub 接缝 / pi-undo 命名）**按 REPORT 推荐处置**；
3. 发布前**先过滤隐私信息、做成通用格式**；
4. `pi-undo` **改名用 `pi-undo-stack`**（包名已是它；要改的是 registry/README 的写法）；
5. 派子代理完成。

## L0 已完成（不在 lane 里）

- **npm 退役**：`pi-session-lock` 6/6、`pi-session-follow` 4/4 版本**全部 deprecate**（消息「retired 2026-12-07: replaced by pi-session-integrity」），`curl registry` 复核 6/6 与 4/4 命中。
- **unpublish 启动但被 npm 策略挡住**（不是权限不足）：`npm-pub unpublish …` → `403 Granular access tokens that bypass two-factor authentication may not perform this action`（`~/.npm/_logs/2026-12-08T07_18_16_795Z-debug-0.log:19`）；纯 `npm` 加 `--force` 是 **假成功**（PUT 404 但退出码 0，同 log 现象），以后判 unpublish 只能读 registry 不能看退出码。
- **需要用户才能做**：新建**不带 2FA bypass** 的 granular token（或经典 token）+ `--otp`，窗口 0.5.0 到 `2026-12-08T12:17Z`、0.7.2 到 `2026-12-09T13:20Z`；过窗即永久保留（unpublish 不可逆地关闭）。

## lane 表

| lane | 标签 | 边界（只写这些） | 交付 | gate |
|---|---|---|---|---|
| `ci-infra` | worker | `.github/workflows/ci.yml`、`.pi/plans/monorepo-20261206/release.sh`、`.pi/plans/plugin-audit-20261208/gate.sh`、`~/.config/systemd/user/pi-wechat-gateway.service`、`~/.pi/agent/skills/software-development/pi-extension-dev/{SKILL.md,references/publish-and-audit.md}` | P1-1/P1-2/P1-5/P1-7 + kit lane 原子写判据 | `--lane ci-infra` |
| `code-fix` | worker | `pi-file-write-guard/{extensions,src,test,package.json,CHANGELOG.md}`、`pi-plugin-kit/{index.mjs,test,CHANGELOG.md}`、`pi-auto/src/units/**`+`pi-auto/test/**`、`pi-session-integrity/{src,test,CHANGELOG.md}` | P1-4 + P2 去重（原子写/判活/`/auto on`/OWNER_VERSION） | `--lane code-fix` |
| `registry-docs` | worker | `registry.tsv`、`README.md`、`sessions.md`、`pi-mailbox/{README.md,contract.md}`、`pi-file-write-guard/README.md`、`pi-undo/README.md`、`pi-undo/CHANGELOG.md` | registry 4 行口径 + pi-undo→`pi-undo-stack` + 退役引用清理 | `--lane registry-docs` |
| `publish-prep` | worker | 4 个待发包的 `package.json`/`README.md`/`.npmignore`/`CHANGELOG.md` + 新增 `scripts/prepublish-scan.mjs` | 隐私过滤 + 通用格式 + `npm pack` 白名单核（**不 publish**） | `--lane publish-prep` |
| `public-plan` | researcher | 只读仓 + 只写 `lanes/public-plan/REPORT.md` | monorepo 转 public 的隐私过滤/secret 扫描方案（**不执行**） | `--lane public-plan` |
| `hub-seam` | worker | `~/pi-hub-suite/pi-hub/src/session-owner.mjs`、其 `package.json`、其 test | P1-6 改用 `pi-mailbox/contract` + `expiresAt` + `~` 展开 | `--lane hub-seam` |

lane 间文件互斥；`code-fix` 与 `ci-infra` 都碰 `pi-auto` 的**不同文件**（前者 src/test，后者不碰）。

## 硬纪律（每 lane）

- 不 `git add/commit/stash`；不 `npm publish`（publish-prep 只做核验，L0 亲自发）；不动别人 lane 的文件。
- 每条改动带**可执行验收命令**；新增/修改判据必须做**阴性控制**（改坏→红→还原→绿），两次退出码写进 `LANE.md`。
- 未发布 npm、bump 只为已定版本（`pi-undo-stack` 不改版本号；4 个待发包保持现有 0.5.0/0.6.2/0.5.0/2.0.0）。
- 外部命令 `timeout -k`；不跑 `pi-plugins refresh`（由 `registry-docs` 用 `python3 build.py --write` 一次生成，避免多写者）。

## gate

`.pi/plans/archive-and-design-remediation-20261208/gate.sh`：`--list | --lane <name> | --lane all [--fast]`，三态。
A 段 = 静态不变量（每 lane 3–6 条，对应 REPORT 的 P1/P2）；S 段 = 分层自测（包测试/typecheck/pack），`--fast` 跳过。
