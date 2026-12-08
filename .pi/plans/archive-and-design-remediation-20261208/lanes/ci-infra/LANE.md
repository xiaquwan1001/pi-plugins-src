# LANE ci-infra（P1-1 / P1-2 / P1-5 / P1-7 + pa6 kit 原子写判据）

## ① 边界（只写这 5 处，未碰包源码/registry/README）
`.github/workflows/ci.yml`、`.pi/plans/monorepo-20261206/release.sh`、`.pi/plans/plugin-audit-20261208/gate.sh`、
`~/.config/systemd/user/pi-wechat-gateway.service`、`~/.pi/agent/skills/software-development/pi-extension-dev/{SKILL.md,references/publish-and-audit.md}`。

## ② 改动（file:line）
- `ci.yml:5` 注释改「matrix 必须与 workspaces 双向差集为空」；matrix 删 `pi-session-lock`/`pi-session-follow`，加
  `pi-session-integrity:47`、`pi-reload-queue:53`、`pi-plugin-kit:54`、`mcp-stdio-server:55`（cmd 取各自 `package.json`
  真有的 `validate`：si=test+check+typecheck、reload-queue=test+check、kit/mcp=test+check+pack:dry）。
- `release.sh:32` `ALL_PKGS` = 12 个现行 workspace，`pi-plugin-kit` 居首、`mcp-stdio-server` 在 wechat/web-search 前（:30 注释写顺序语义）。
- `release.sh:38-47`（L0 裁定 Q1-A）：干净闸门只对 `--publish` 硬性；`MODE=dry` + `MONOREPO_ALLOW_DIRTY=1` 跳过并打
  `WARN 跳过干净闸门（…）：本读数不代表能指回某个 commit`。
- `pa6 gate.sh:172-184` 新增 `A:kit 之外无原子写副本（writeFileSync+renameSync）`：判据取「同一文件既有 `writeFileSync`
  又有 `renameSync`」（单看 renameSync 会误伤 mailbox 收件箱改名）；白名单只 `pi-mailbox/src/contract.mjs`（对外契约
  第二真源，外部仓直接 import 裸 `.mjs`，不能加 kit 依赖），理由在 :173-180。
- 已装单元：删退役键 `Environment=PI_WECHAT_DELIVER=queue` + 其注释行（现 51 行，与模板对齐）。
- `SKILL.md:103-106`、`references/publish-and-audit.md:17-20`：改「先 `npm unpublish <pkg>@<ver>`，不能才 `deprecate`」，
  指针改 `rules/publish-ci.md`「先 unpublish」+ `registry.tsv:20-21`；写入今日实测坑（2FA-bypass token → `403 … may not
  perform this action`；纯 `npm … --force` → PUT 404 却退出码 0 的假成功 ⇒ 只能读 registry 判成败）。

## ③ 验收读数（可复跑）
- 收口：`bash .pi/plans/archive-and-design-remediation-20261208/gate.sh --lane ci-infra; echo rc=$?` → **rc=0**
  `SUMMARY pass=9 fail=0 skip=0`（S:monorepo `pass=25 fail=0 skip=6`、S:release rc=0）。
- matrix：`matrix-only: [] workspaces-only: []`；`npm pkg get name -w <四包>` 均无 `No workspaces found`。
- 发布：`bash release.sh --dry-run`（脏树）rc=1；`MONOREPO_ALLOW_DIRTY=1 bash release.sh --dry-run` → **rc=0** 且 12 行逐包
  （8 DRY + 4 SKIP）；`MONOREPO_ALLOW_DIRTY=1 bash release.sh --publish` → rc=1 `工作区不干净`（逃逸口只对 dry）。
- systemd：`daemon-reload` rc=0；`is-active pi-wechat-gateway` → `active`（未 restart）；`grep -c PI_WECHAT_DELIVER <unit>` → `0`。
- skill：`grep -rnE 'deprecate[^a-zA-Z]{0,8}而不是[^a-zA-Z]{0,8}unpublish' ~/.pi/agent/{skills,rules}` → 无输出。
- pa6 阴性控制（Q2-A，诚实报红）：真树 `--lane kit --fast` → **rc=1**，唯一红点 `non-kit-atomic-write:
  pi-session-integrity/src/paths.mjs`（bg/timer store 已被 code-fix 15:36 改成 kit）。隔离副本 `/tmp/ci-infra-neg`：基线
  rc=1 → 把 `pi-auto/src/units/bg/store.ts` 改回内联 `writeFileSync`+`renameSync` → rc=1 且命中多出该文件（判据跟代码走）
  → 还原 + 副本里 `si paths.mjs:134` 的 `writeJson` 委派 kit → **rc=0**（白名单未误伤）。

## ④ 跨 lane / 风险
- **绿依赖 `code-fix`**：`pi-session-integrity/src/paths.mjs:134-142` 副本清掉后 `pa6 --lane kit` 才绿；此前 `--lane all` 会红。
- systemd 只 `daemon-reload` 未 restart：退役键已失效（`config.ts:62-70` 对 `queue` 静默）⇒ 不需重启即生效；要重启由 L0 决定
  （单通道网关，停 = 全仓收不到微信）。
- `release.sh` dry 逃逸是 L0 批的越界改动（原边界仅 :30）；`--publish` 语义未变。
- 未 `git add/commit/stash`，未 publish，未改 registry/README/包源码；`/tmp/ci-infra-neg` 是可删的只读实验副本。
