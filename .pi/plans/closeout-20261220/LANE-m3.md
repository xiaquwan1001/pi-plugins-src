# LANE-m3 —— pi-auto-core 0.4.0 版本漂移修复

**lane**：m3（worker）｜**基线**：`~/pi-plugins` HEAD `514230c` + 工作区改动
**写面**：只改版本/依赖/CHANGELOG/根 `package-lock.json`/`registry.tsv`/本报告（未 commit/tag/push；未发布 npm；未安装；未写生产状态）

## 1. 问题与修复口径

实测：`pi-auto-core/package.json` = `0.4.0`，npm latest = `0.3.0`；全部消费方 `package.json` 依赖已写 `^0.4.0`，但 npm 已发布旧包仍挂旧依赖（`pi-auto-bg@0.2.0` → `^0.2.0`、`pi-taskboard@0.4.0` → `^0.3.0`、`pi-mailbox@0.14.0` 无 core 依赖等）。按 monorepo 发布规则：core 保持 `0.4.0` 作为发布先行包；所有依赖改动的消费方用 patch 抬版，使新发布的包携带 `pi-auto-core ^0.4.0`。

**版本清单（本地待发布）**

| 包（目录） | npm 包名 | 本地旧版 | 本地新版 | npm 已发布旧版 | 依赖变更 |
|---|---|---|---|---|---|
| `pi-auto-core` | pi-auto-core | 0.4.0 | **0.4.0**（不变） | 0.3.0 | 无（`pi-plugin-kit ^0.6.9`） |
| `pi-auto-bg` | pi-auto-bg | 0.2.0 | **0.2.1** | 0.2.0 | `pi-auto-core ^0.4.0`（旧包 `^0.2.0`） |
| `pi-auto-boot` | pi-auto-boot | 0.1.0 | **0.1.1** | 0.1.0 | `pi-auto-core ^0.4.0`（旧包 `^0.2.0`） |
| `pi-auto-timer` | pi-auto-timer | 0.2.0 | **0.2.1** | 0.2.0 | `pi-auto-core ^0.4.0`（旧包 `^0.2.0`） |
| `pi-auto-lease` | pi-auto-lease | 0.2.0 | **0.2.1** | 0.2.0 | `pi-auto-core ^0.4.0`（旧包 `^0.3.0`） |
| `pi-auto` | pi-auto-unattended | 7.4.0 | **7.4.1** | 7.4.0 | `pi-auto-core ^0.4.0`（旧包 `^0.3.0`） |
| `pi-agent-handoff` | pi-agent-handoff | 0.14.0 | **0.14.1** | 0.14.0 | `pi-auto-core ^0.4.0`（旧包 `^0.3.0`） |
| `pi-mailbox` | pi-mailbox | 0.14.0 | **0.14.1** | 0.14.0 | `pi-auto-core ^0.4.0`（旧包无 core 依赖；P-3 已落等待箱 helper） |
| `pi-taskboard` | pi-taskboard | 0.4.0 | **0.4.1** | 0.4.0 | `pi-auto-core ^0.4.0`（旧包 `^0.3.0`） |

无「无需发版」豁免：8 个消费方均已改变发布依赖，必须 patch 抬版才能在发布后生效。`pi-auto-core/package.json` 核对无需改动（已为 0.4.0，`files` 含 `src/`，`exports` 齐备，依赖 `pi-plugin-kit ^0.6.9` 已发布）。

**发布顺序（父会话收口）**

1. 先发 `pi-auto-core@0.4.0`（其它包依赖 `^0.4.0`）。
2. 再发消费方（互相无依赖顺序约束，均只依赖 core 与已发布的 L0/L1 包）：
   `pi-auto-bg@0.2.1`、`pi-auto-boot@0.1.1`、`pi-auto-timer@0.2.1`、`pi-auto-lease@0.2.1`、`pi-auto-unattended@7.4.1`、`pi-agent-handoff@0.14.1`、`pi-mailbox@0.14.1`、`pi-taskboard@0.4.1`。
3. 发布后由父会话安装/更新宿主 `settings.json` 的对应版本，并把 `registry.tsv` install 列的「未发布，待父会话发布 X」改为 `npm:pkg@X`；同步根 `README.md`（`build.py` 生成）、`pi-plugins-ecosystem/catalog.json`（`node scripts/check-catalog.mjs --write`，均不在 m3 写面）与宿主 `node_modules`。

## 2. 改动文件（均在 m3 写面）

| 文件 | 改动 |
|---|---|
| `pi-auto-bg/package.json`、`pi-auto-boot/package.json`、`pi-auto-timer/package.json`、`pi-auto-lease/package.json`、`pi-auto/package.json`、`pi-agent-handoff/package.json`、`pi-mailbox/package.json`、`pi-taskboard/package.json` | `version` patch 抬升（见上表）；依赖字段已是 `pi-auto-core ^0.4.0`，未改源码 |
| 上述 8 包 `CHANGELOG.md` | 顶部记新版条：依赖 `^0.4.0` + patch 抬版理由 + 「待父会话发布（npm 仍旧版）」；`pi-mailbox` 新增 `0.14.1` 条（保留 0.14.0 原文） |
| `pi-auto-core/CHANGELOG.md` | `0.4.0` 标题与末行改为「待父会话发布；npm 仍 0.3.0」并列出消费方抬版清单 |
| 根 `package-lock.json` | `npm install --package-lock-only --offline --ignore-scripts --no-audit --no-fund` 更新 8 个 workspace 版本（并手工剔除了命令顺带带出的无关 `pi-pool-signal` peerDependencies hunk，保持最小 diff） |
| `registry.tsv` | 9 行 install 列改为 `npm:<pkg>（未发布，待父会话发布 <newver>）`（不伪称已发布；C25 合法跳过），状态列前置本次版本/依赖说明；顺带校正可实测用例数（core 7→27、mailbox 148→154、handoff 154→155） |
| `.pi/plans/closeout-20261220/LANE-m3.md` | 本报告 |

未改：任何源码、`pi-auto-core/package.json`（无需改）、根 `README.md`、`pi-plugins-ecosystem/catalog.json`、`docs/night-ops.md`、m1/m2/m4 文件；未 `git add`/commit/tag/push。

## 3. 验收命令读数（采样时刻 2026-12-20 16:20 本机）

| 命令 | 读数 | rc |
|---|---|---|
| `node --test pi-auto-core/test/*.test.mjs` | `tests 27 / pass 27 / fail 0` | 0 |
| `node tests/contracts/contract-check.mjs` | `SUMMARY pass=34 fail=0`（C25: 19 个 npm 段一致，0 条「本地 X 未发布」） | 0 |
| `npm run typecheck` | 无输出（通过） | 0 |
| `node tools/boundary-gates.mjs g5` | `G5 capabilities=27 violations=0`（父会话把 `wake-offline.mjs` 内联 sha256 改走 `pi-plugin-kit#sha256Hex` 后复跑） | 0 |
| `bash .pi/plans/closeout-20261220/gate.sh --lane m3` | `core-040 PASS` / `deps-caret-040 PASS` / `registry-not-unpublished PASS` / `core-tests PASS` / `contract-check PASS` / `g5 PASS` / `m3-report PASS`（父会话复跑 rc=0） | 0 |

各包实测（采样时刻，用于核对，未改源码）：
- `pi-auto-bg`：tests 18 / pass 18 / fail 0；`pi-auto-boot`：20/20/0；`pi-auto-timer`：27/27/0；`pi-auto-lease`：9/9/0。
- `pi-auto`：141/141/0；`pi-agent-handoff`：155（pass 149 / skip 6 / fail 0）；`pi-mailbox`：154/154/0。
- `pi-taskboard`：受并行 m2 写面（`src/wake-offline.mjs`、`test/wake-offline.test.mjs`）采样时仍在变动影响，实测 147 tests / pass 142 / fail 5（失败均在 wake-offline 相关）；该包非 m3 写面，未改动。

**正控/阴控（本轮 m3 自身）**
- 正控：9 个包版本/依赖/lock 一致性脚本全 PASS（core 0.4.0；8 消费方 patch 版 + `pi-auto-core ^0.4.0`；lock 版本同步）。
- 阴控（negative control）：同脚本对旧版本常量 `0.2.0` 断言返回 false（`old 0.2.0 rejected`）；`grep -lE '"pi-auto-core": "\^(0\.[0-3]\.0)"'` 在 8 消费方命中 0；`grep -c "本地 0.4.0 未发布" registry.tsv` = 0（grep 无命中 rc=1 属预期）。

## 4. gate 结论（父会话复跑后）

- **gate 退出码：0**（`bash .pi/plans/closeout-20261220/gate.sh --lane m3`，父会话在 m2/m4 收口并修复 g5 后复跑：`SUMMARY pass=1 fail=0 skip=0`）。
- 并行阻塞已解除：父会话将 `pi-taskboard/src/wake-offline.mjs` 的 `refsFingerprintOf` 从内联 `crypto.createHash("sha256")` 改为 `import { sha256Hex } from "pi-plugin-kit"`，g5 复跑 `capabilities=27 violations=0`；m4 的 `callback.mjs` 语法已恢复、`npm run typecheck` rc=0。
- m3 自身项全过：core 0.4.0、8 消费方 `^0.4.0`、registry 无「本地 0.4.0 未发布」、core tests 27/27、contract-check 34/34、typecheck rc=0、g5 PASS。

## 5. 交接（父会话待办）

1. 发布：`pi-auto-core@0.4.0` 先发；随后发 8 个消费方 patch 版（§1 表）。
2. 安装：按发布结果更新宿主 `settings.json` / `node_modules`。
3. 登记收口：发布后把 `registry.tsv` 9 行的 `npm:<pkg>（未发布，待父会话发布 X）` 改为 `npm:<pkg>@X`；重建根 `README.md`；跑 `node scripts/check-catalog.mjs --write` 同步 `pi-plugins-ecosystem/catalog.json`（当前随版本 bump 会暂漂，不在 m3 写面）；必要时同步 `docs/night-ops.md` 版本表。
4. 已完成：m2 的 g5 违规由父会话修复并复跑 gate m3 rc=0。

---

**gate 退出码：0**
