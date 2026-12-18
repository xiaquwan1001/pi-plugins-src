# REVIEW — 9 仓 → monorepo 收敛（独立复核，只读）

对象：`HEAD=fc9e3cb`（复核中途产出方又推了 actions@v7，已重跑并落到这个 commit）；基线 `~/backups/monorepo-20261206/*.{repo,files}`。下列命令均已实跑。
负面控制在 `/tmp` 副本里做，做完 `git reset --hard` + `rm -rf`；副本基线 38 PASS/0 FAIL 后才注入，实仓 `git status` 仍只有本文件。

## 1. 没丢文件 — PASS
`git ls-tree -r HEAD:<pkg>` 与 `git -C <pkg>.repo ls-tree -r <导入 sha>` 逐条比 (blob sha, path)：9/9 全等（213 文件），只少了 9 个 `.github/workflows/ci.yml` + 4 个 `package-lock.json`（handoff/write-guard/wechat/web-search）。
`git ls-files '*/package-lock.json'` 只剩根 1 个；`find . -name ci.yml` 只剩 `.github/workflows/ci.yml`。
基线坑：备份 `.repo` 的 HEAD 已是**归档横幅提交**（比收敛时多 1 条），拿「备份 HEAD」直接比会得到 9 个 README 假差异 ⇒ 必须比 9 条 `Add '<dir>/' from commit <sha>` 里的 sha。

## 2. 历史没丢 — PASS
`git log --merges --format=%s | grep -c "Add '"` = 9，且每条 merge 的 `^2` == 对应导入 sha；逐包 `git rev-list --count <sha>` 单仓=备份（8/9/11/19/9/9/108/20/32 全相等）。
`git cat-file -e fe45b49 42fd4bb` 均可达；`git rev-parse fe45b49:core.mjs` == `HEAD:pi-session-lock/core.mjs`、`42fd4bb:config.ts` == `HEAD:web-search/config.ts`。
限制：`git log --all -- <dir>/` 只有 7 条、`--follow` 不生效（导入提交的树在根，前缀不匹配）⇒ 证明靠「图可达 + 提交树内 blob 相等」，不能靠路径 log。

## 3. 运行面没变 — PASS
`grep -n 'pi-plugins/' ~/.pi/agent/settings.json` = 7 条直装路径仍在（wechat=CLI/MCP、session-follow=依赖，未直装，符合预期）。
9 包 `npm pack --dry-run -w <dir>` 全 rc=0，且 `--json` 的**文件路径列表与备份仓 pack 逐条相等**（7/5/13/7/11/9/37/13/25）；`npm ls -w pi-session-lock` = `pi-session-follow@0.1.1 -> ./pi-session-follow`；5 包 `check` import 冒烟全 ok。

## 4. 验收面没变弱 — PASS（1 处回退，见「必须修」）
`bash .pi/plans/monorepo-20261206/gate.sh` = pass=38 fail=0 skip=0 exit 0（在干净副本里跑，实仓被本文件未提交态影响）；`node pi-mailbox/bin/contract-check.mjs` = 13/13；旧 `plugin-audit-20261206/gate.sh --lane all` = 2 行 SKIP 说明 + exit 77。
逐包对旧 ci.yml：handoff/auto/wechat 的 `validate` 覆盖更多步、contract 移到根 job 真跑 ⇒ 8 包无回退；只有 context-meter 少一步。

## 5. 负面控制 — PASS（三条都红，已还原）
- 副本 `git rm pi-mailbox/README.md` + commit ⇒ `FAIL A:files:pi-mailbox 与快照不同：9a10 > README.md`，gate exit 1
- 副本删掉 ci.yml 里 `run: node pi-mailbox/bin/contract-check.mjs` ⇒ `FAIL D:ci-contract CI 未接契约 gate`，exit 1
- 副本 `pi-session-lock` 版本 0.7.1→0.7.2 + commit ⇒ `FAIL A:blob:pi-session-lock package.json blob 不一致`（`A:files` 仍 24 文件 PASS），exit 1

## 顺手核
`gh api repos/xiaquwan1001/pi-plugins --jq .private` = true；9 个旧仓 archived 全 true（**真名是 `pi-context-readout` / `pi-web-search-local`**，用目录名查会 404），9/9 `commits?per_page=1` = `docs: 归档横幅（…并入 monorepo…）`。
CI matrix 9 个 `cmd` 用 `node -p` 逐个确认存在；`apt: "jq tmux"` 只给 pi-auto，且只有 `pi-auto/test/lib.test.sh` 真用 jq；`actions/checkout@v7`、`actions/setup-node@v7` 存在（latest v7.0.1 / v7.2.0）。
`release.sh --dry-run` = 9 SKIP（已在 registry）+ exit 0；`pi-plugins check` = 无漂移。

## 必须修
- P1 `.github/workflows/ci.yml:37` context-meter 用 `cmd: test`，旧 ci.yml 是 `npm test` **+ `npm run check`**（extension import 冒烟）；收敛后该步在 CI 和 gate 里都不跑了。最小修：`cmd: validate`（该包 `validate = test && check`）。

## 可选
- P2 `gate.sh:38` 用 `git ls-files` 只比**文件名**，与 gate.sh:6 注释「逐字一致」不符（A:blob 只兜 package.json）。最小修：改比 `git ls-tree -r` 的 blob sha（我按此跑过，9/9 全等，可直接换）。
- P2 `release.sh:45/49` `who="$(… | tail -1)"; [ $? -eq 0 ]` 判的是 `tail` 状态 ⇒ `--publish` 下 whoami 失败会被当 OK。改为 `if ! who=$(timeout …); then`。
- P2 旧审计 gate 的 l0（`pi-plugins check` 漂移）与 l1–l14 静态锚点现在无处运行（`gate.sh:28` 提前 exit 77）；若仍要守，把 `pi-plugins check` 挪进 monorepo gate 的 B 面。
- 既有问题（非本次改动）：`~/.pi/agent/settings.json:115` 仍引用不存在的 `../../pi-plugins/pi-undo`。

## 已知限制
- subtree 不带 tag：单仓 `git tag` = 0，9 个已发布版本的 `v<ver>` tag 只在旧仓/备份里；`release.sh` 只给新版本打 `<pkg>@<ver>`，可选择性回填。
- 「备份 `.repo` HEAD = 收敛时状态」不成立（多一条横幅提交），正确基线是导入 sha；子孙仓 HEAD 与单仓内容的唯一差异就是那条横幅。
- 本文件所在 `.pi/plans/monorepo-20261206/lanes/` 未提交期间，实仓 gate 会 `FAIL D:clean 未提交: ?? …/lanes/`（提交后即 0，副本已验证 38/0/0）。
- 本复核没跑 9 包完整测试（保持只读、避免动 `~/.pi` 状态）；CI/gate 层面已覆盖。

## 父会话裁定（2026-12-06 23:4x）

- P1（context-meter CI 少 `check`）→ **已修**：matrix `cmd: validate`（= test && check），CI 复跑 10/10 绿。
- P2-1（gate 只比文件名）→ **已修**：改比 `(blob,path)`，基线用 subtree 导入提交 `^2`（备份仓 HEAD 多了一条归档横幅，不能当基线）。9/9 包逐条全等。
- P2-2（release.sh `whoami` 判的是 `tail` 状态）→ **已修**：`if ! who=$(…); then`。
- P2-3（旧 gate 的 l0 静态锚点无处跑）→ **已修**：`pi-plugins check` 移进 monorepo gate 的 `B:registry`。
- 既有问题（settings.json 陈旧键 `../../pi-plugins/pi-undo`）→ **不动**：它只在 `extensionChangelogVersions` 里，不在 `packages`，按本批「不动 ~/.pi/agent」约束上报用户。
- 已知限制（subtree 不带 tag）→ **已缓解**：9 个 `<pkg>@<ver>` tag 回填到各自导入的发布提交并推送。
