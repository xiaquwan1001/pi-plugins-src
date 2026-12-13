# REPORT — 私有仓 Actions 分钟数削减（2026-12-13）

## 0. 真实账单读数（`gh api "/users/xiaquwan1001/settings/billing/usage?year=2026&month=12"`）

| 项 | 读数 |
|---|---|
| 计划 | GitHub **Pro**（含 3000 Actions min/月，`gh api /user --jq .plan`） |
| 2026-12 私有仓累计（13 日 17:xx） | **2896 min** ⇒ 剩 **104 min**；`netAmount` 仍全 0（未超额） |
| 其中 pi-plugins | **2718 min（94%）**；limbus-auto 123；mpv-repro 35；其余 20 |
| 2026-11 私有仓 | 82 min（pi-plugins 当月几乎没跑 CI）⇒ **增量完全来自 12 月的 pi-plugins 重 CI** |
| 超额价格 | Linux $0.006/min（ARM $0.005 / Windows $0.010 / macOS 3-core $0.08） |
| 按天 | 12-09:764 / 12-11:578 / 12-13:389 / 12-12:332 / 12-10:309 / 12-06:220 … |

口径校验：我按 job 时序自己算的 12-01→13 = 2583 min，账单 2666 min（当日快照），**偏差 3.2%**（边界 run 归属）。
本会话自己推的 CI 也计进去了：pi-plugins 从 2666 → 2718（+52 min，含两次 workflow 报错的 run 与两次实验）。

## 1. 落地的三件事（都在 pi-plugins，均已 push 且 CI 绿）

| commit | 内容 | 实测效果 |
|---|---|---|
| `00d5634`+`7f1e2d1` | `push.tags-ignore: ['**']`（**必须同时写 `branches`**）+ `paths-ignore` 四个永不发布路径 | 挡掉 29 次 tag push = **456 min/30d** |
| `8e9c95c`+`4d6689a`+`ee7e54e` | 矩阵整表动态化：`changed` job 按改动面从 `scripts/ci-matrix.json` 切表，`packages` 只判 `any` | 单包 push 实测 **15 job → 3 job** |
| 同批 | 契约门 C26 与历史门 `archive-and-design-remediation A:ci` 的数据源同步搬到 SSOT JSON；新门 `gate.sh` 11 条 | 不变量不变，两个门都绿 |

### 端到端验证（不是推断）
- 临时分支 `exp/ci-changed-skip` 连推两次只改 `pi-hub-status/test/command.test.mjs`：
  - 第一次（新分支，`before` 全 0）⇒ `all=true`，16 job（fail-open 正确）
  - 第二次（`before` 可用）⇒ **只跑 3 个 job**：变更面 / 跨仓契约 gate / pi-hub-status
  - （该 job 红是我故意塞了 `#` 开头的坏行到 `.mjs`，随后整支删除，未进 main）
- `main` 上 `4d6689a` 的 run 49092600993：**16/16 job 全绿**。
- `paths-ignore` 实测：`4b91138`（只改 `.pi/plans/**`）push 后 **CI 连一个 run 都没建**（0 分钟）。
- 公开快照：`scripts/export-public-snapshot.sh` → `block=0 / 341 文件 / 4.5M`，快照内 `npm install` rc=0、
  `npm run typecheck` rc=0、选择器自测 19 例全绿 ⇒ 该批不破坏「转公开」那条路。

## 2. 踩到的两个坑（已写进 ci.yml 注释与门禁断言）
1. **`jobs.<id>.if` 不能用 `matrix` 上下文**（if 在 `strategy.matrix` 展开之前求值）。第一版
   `if: contains(..., format(' {0} ', matrix.pkg))` → GitHub 判「workflow file issue」，**一个 job 都不建**。
2. **`matrix:` 必须是 mapping**（`include:` 是键）。直接 `matrix: ${{ fromJson(...) }}` 给数组，
   packages job 在展开期就失败，而且**不出现在 run 的 job 列表里** —— 表现是「另两个 job 绿、整条 run 红」，
   很容易被误读成「没变更所以跳过」。

这两个坑的共同教训：跳过判据的失败形态是「静默少跑」，所以选择器校验不过时**直接 exit 1**（红），
不回退成空表；空表会让 packages 集体跳过 = 假绿。

## 3. 预期收益与仍需处理
- 结构收益：pi-plugins 每次 push 从 15 job 降到 `2 + 改动包数`；按 30 天实测 **0.72 包/提交**、
  push 约 4 提交/次估 ≈ 2–3 包/push ⇒ 约 **2666 → 700–900 min/月**（估算，下个账单月用真实读数复核）。
- 但额度只剩 104 min：**本批改动救不了 12 月**，只是把后续月份的斜率压低。要立刻止住，只剩两条：
  1. 暂停 pi-plugins 的自动 push CI（或改成 nightly），2. 转公开（公开仓 Actions 免费）。
- limbus-auto（123 min/月）同类做法可再省，优先级低于上面两条。

## 4. 顺手发现的存量问题（不是本批引入，未修）
`bash .pi/plans/monorepo-20261206/gate.sh --fast` 的 `B:registry` 红：`registry.tsv` 已是
`pi-mailbox@0.10.4`，README 仍是 `0.10.3` ⇒ 发 0.10.4 的那次没跑 `python3 build.py --write`。
另外 5 条 `A:blob:*` pkgjson 基线漂移是第 7 轮以来就有的存量红。两者都不在批内，未改动别人的
README/sessions 生成物（只在本批 REPORT 里记录）。

## 5. 2026-12-13 追加：按「推荐」处理的两项

### 5.1 公开形态 = 已存在的 `xiaquwan1001/pi-plugins-src`（不是新建仓）
查证：公开快照仓早在 `archive-and-design-remediation-20261208` 批就按用户裁定建好了（本批 REPORT 记过
「用户裁定：公开仓用推荐名 `xiaquwan1001/pi-plugins-src`」），由发版流程用 `scripts/export-public-snapshot.sh`
重建、用 `check-release-face --verify-snapshot` 验版本面，12 个包的 `package.json` 的 `repository`/`homepage` 已指向它。
**本批犯的错**：我先按旧报告的「推荐 B」新建了一个 `xiaquwan1001/pi-plugins-public`，是重复仓 —— 已改回 private
（`delete_repo` scope 未授权 ⇒ 删不掉，需人工删或 `gh auth refresh -h github.com -s delete_repo`）。
正确动作是刷新 `pi-plugins-src`：
- 快照 `a89afbf`（noreply 身份）：带上了本批的 ci.yml / ci-changed.mjs / ci-matrix.json / contract-check.mjs；
- `bash scripts/check-release-face.sh --verify-snapshot` → **14/14 个包 version 一致，pass=15 fail=0**。
- 6 张 `*/docs/demo.png` 逐张目检过（`/tmp/pi-demo*` 演示 HOME，无真实路径/密钥/账号）⇒ 可以公开，保持现状。

### 5.2 存量漂移清零
| commit | 内容 | 判据 |
|---|---|---|
| `a5beff5` | `python3 build.py --write` 回填 pi-mailbox 0.10.4 与会话条目 | `monorepo gate` → `B:registry` PASS |
| `e858618` | 回填 5 个包的 `package.json` 基线 + 新增 `pkgjson-expected/REASONS.md` 逐条写理由 | `A:blob:*` 5 条转 PASS（fast 门 `pass=26 fail=0 skip=5`） |

### 5.3 仍留给人工
1. 删除遗留的 `xiaquwan1001/pi-plugins-public`（当前 private；需 `delete_repo` scope）。
2. 公开仓没有 LICENSE（等同「保留所有权利」，别人可读不可合法复用）—— 要不要加许可证是你的选择，本批没动。
3. limbus-auto（123 min/月）同款 paths-ignore 未做：额度已降到可控区间，收益 < 一次改动风险。
