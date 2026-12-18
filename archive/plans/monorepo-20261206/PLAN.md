# PLAN: 收敛成 monorepo（`~/pi-plugins` 单仓 + npm workspaces）— 2026-12-06

> 依据：`../plugin-audit-20261206/REPORT.md` §3（5 份 `mailboxRoot`、6 份原子写、契约 gate 在 CI 里恒 SKIP）。
> 用户裁定（2026-12-06）：审计整改可提交推送（已完成）+ **可以收敛**。

## 目标与验收

- 目标一句话：把 9 个独立仓合并成 `xiaquwan1001/pi-plugins` 单仓（保留各自 git 历史），用 npm workspaces 保持「每包独立发布」，把跨仓契约 gate 变成 CI 里的**真检查**。
- 全局 gate：`bash .pi/plans/monorepo-20261206/gate.sh`（0 过 / 1 挂 / 77 全 SKIP）。
- **不改变的关键约束**（打破这条即回滚）：
  1. `~/.pi/agent/settings.json` 里的 `../../pi-plugins/<dir>` 路径**不变**（目录名原地保留，不做 `packages/*` 重排）；
  2. 每个包仍是独立 npm 包（name/version/`files`/bin 不变），可单独 `npm publish`；
  3. `pi-plugins` CLI（`~/bin/pi-plugins`）与 `registry.tsv`/`build.py` 生成物语义不变；
  4. pi 能照旧加载全部扩展（`pi -p` 下 9 个包 import 冒烟）。
- 不改动声明：不删任何旧仓（旧仓转 archived 只读，作为公开源码与历史备份）；不动 `~/.pi/agent` 下任何配置；不发 npm 版本。

## 布局

```
~/pi-plugins/                  ← 新 git 仓（private: xiaquwan1001/pi-plugins）
  package.json                 ← private:true + workspaces（9 个目录）
  .github/workflows/ci.yml     ← matrix: 每包 test/check + 契约 gate（真跑）+ pack:dry
  pi-agent-handoff/            ← 原目录名不变（subtree 导入，保留 history）
  context-meter/
  pi-file-write-guard/
  pi-session-lock/
  pi-session-follow/
  pi-mailbox/
  pi-auto/
  web-search/
  pi-wechat-gateway/
  registry.tsv  build.py  README.md  sessions.md  archive/  .pi/
```

## 阶段（单写者串行；本批不派并行 writer，避免同仓并发写 index）

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P0** | 9 仓 audit 整改提交推送（已完成：8 仓 push，context-meter 无改动） | 各仓 `ahead=0` |
| **P1** | `git init ~/pi-plugins` + 根 `.gitignore` + 根 `package.json`(workspaces) + 根 `README`/`registry`/`build.py`/`.pi/` 首提交 | `git log --oneline` 有首提交；`git status` 干净（仅忽略项） |
| **P2** | 逐包 `git subtree add --prefix=<dir> <原仓路径> <branch>`（保留历史）；`node_modules` 从备份搬回 | `git log --oneline -- <dir>` 能看到该包历史 |
| **P3** | `npm install` 生成 workspace 链接；`pi-session-lock` 的 `pi-session-follow` 依赖改成可链接的版本范围；替换手搓 `node_modules` 软链 | `npm ls -w pi-session-lock` 指向 workspace；`node -e import` 冒烟 |
| **P4** | 根 CI：matrix 跑每包 `npm test`（auto 走 `validate`）+ 契约 gate（现在能真跑，不再 SKIP）+ 每包 `npm pack --dry-run` | 本地 `gate.sh` 0；workflow 语法 `act`/`yq` 级校验（无 act 就 node 解析 YAML） |
| **P5** | 发布面：`npm-pub publish -w <pkg>` + tag 约定 `<pkg>@<ver>`；更新 `.pi/plans/*/publish*.sh` 里的路径（脚本仅供参考，不接线） | 干跑 `npm publish --dry-run -w pi-mailbox` 成功 |
| **P6** | registry/README：`repo` 列改成 `github.com/xiaquwan1001/pi-plugins/tree/main/<dir>`（npm 仍按包名）；`pi-plugins refresh` 重建 | `pi-plugins check` 无漂移、`doctor` 正常 |
| **P7** | 推送新仓（private）；旧 9 仓各加一条「已并入 monorepo」README 横幅 → archived 只读 | `gh repo view` 见 archived；旧仓 README 顶部有横幅 |
| **P8** | 独立 reviewer 复核（非产出方）：跑 gate、抽查 subtree 历史完整性、pi 加载冒烟、旧仓 archived 状态 | `lanes/review/REREVIEW.md` |

## 回滚

- P1–P6 全在**新仓**内做，旧仓与 `settings.json` 一律不动 ⇒ 回滚 = `rm -rf ~/pi-plugins/.git`（及根 `package.json`/`.github`），目录内容与原来完全一致（subtree 导入的是同一批文件）。
- 旧仓在 P7 之后才 archive，且 archive 可逆（`gh api -X PATCH repos/.../archived=false`）。
- 备份：P2 把每个包的 `.git` 与 `node_modules` 先移到 `~/backups/monorepo-20261206/<dir>/`，验证通过后才清理。

## 人工门

1. GitHub 新仓可见性：已按此执行 **private**（含 `.pi/plans/**` 内部审计与被忽略端点等细节）；旧仓保持 public+archived ⇒ 源码公开性不变。若要 public 需先剔除 `.pi/plans`。
2. ~~npm 发版~~ **已完成 2026-12-06**：8 个包发版（`pi-mailbox` 0.5.0 走 minor，其余 patch），`context-meter` 0.1.4 无代码改动跳过；`<pkg>@<ver>` tag 已推。线上 systemd 重装（wechat unit 已改，未 `install`）仍需人执行。

## 裁定记录

| 时间 | 阶段 | 决定 | 依据 |
|---|---|---|---|
| 2026-12-06 21:4x | P0 | 9 仓审计整改提交推送完成（8 仓 push，context-meter 无改动） | 各仓 `ahead=0` |
| 2026-12-06 21:5x | P1 | 根仓 `git init`，首提交只含 registry/build.py/README/.pi/archive（不入 gitlink） | `git ls-files -s \| awk '$1=="160000"'` 为空 |
| 2026-12-06 22:0x | P2 | 9 包逐个 `git subtree add`（保留历史），文件清单 9/9 逐字一致 | 每包 tracked 数==快照、package.json blob 相等 |
| 2026-12-06 22:1x | P3 | 根 workspaces + 单一 lock；workspace 链接 `pi-session-lock -> ./pi-session-follow` | 9 包 `npm run <cmd> -w` 全 OK |
| 2026-12-06 22:2x | P4 | 根 CI（contract job + matrix 9 包 + pack dry-run），删 9 个子包 CI | `::group` 本地逐包跑过；YAML 可解析 |
| 2026-12-06 22:3x | P5 | `release.sh`（--dry-run 默认，幂等 SKIP 已发布版本） | 9/9 SKIP、fail=0 |
| 2026-12-06 22:4x | P6 | registry `repo` 列改 monorepo 路径；build.py 文案 + `pi-plugins doctor` 按仓去重 | `pi-plugins check` 无漂移、doctor 正常 |
| 2026-12-06 22:5x | P7 | 推送 `xiaquwan1001/pi-plugins`（private，SSH）；9 旧仓加归档横幅并 `archived=true` | `git push` ok；9/9 archived=true |
| 2026-12-06 23:0x | 自检 | monorepo gate 38/38 PASS；旧审计 gate 诚实 exit 77 | `gate.sh` rc=0 / legacy rc=77 |
| 2026-12-06 23:1x | P8 | 派独立 reviewer 复核（完整性/历史/运行面/验收面 + 3 组负面控制） | 5/5 PASS，P0=0 P1=1 P2=3 |
| 2026-12-06 23:3x | P8 修复 | P1：context-meter CI 改 `validate`（补回 import 冒烟）；P2：gate 完整性改比 `(blob,path)` 且基线用导入提交 `^2`、`pi-plugins check` 移入 B 面、`release.sh` whoami 判据修正 | 修完 `gate.sh` = **pass=39 fail=0**；CI 10/10 绿 |
| 2026-12-06 23:4x | 附 | 回填 9 个 `<pkg>@<ver>` tag 到各自导入的发布提交并推送 | `git push --tags` = 9 个 new tag |
| 2026-12-06 23:4x | 余 | settings.json 的 `extensionChangelogVersions` 里 `../../pi-plugins/pi-undo` 是**陈旧键**（不在 `packages`，只影响版本标注）；按「不动 ~/.pi/agent」约束留给用户 | 复核顺手发现（既有问题） |
