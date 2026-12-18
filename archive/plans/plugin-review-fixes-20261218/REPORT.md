# REPORT —— plugin-review 审计修复（2026-12-18）

> 依据：`PLAN.md` lane 表 + `evidence/audit-baseline.md` + 首轮 `~/.local/state/plugin-review/latest.md`。
> 结论：A/B/C/D 四条 lane 全部完成；`gate.sh` 11/11 PASS、`tools/verify.sh` 11/11 PASS；独立 reviewer **PASS-WITH-NOTES（P0=0 / P1=0 / P2=2）**。
> 本批**未改版本号、未动 registry.tsv / catalog.json、未 publish**（发版待办见 §4）。

## 1. 落地清单

| lane | 结果 | 关键文件 |
|---|---|---|
| A（8 包 README 主题） | 补 8 包缺的 `troubleshoot`/`env`/`limits` 章节（只写源码实证；`+151` 行纯新增） | `pi-session-integrity/README.md`、`pi-mailbox/README.md`、`pi-auto/README.md`、`pi-undo/README.md`、`pi-plugin-kit/README.md`、`pi-hub-status/README.md`、`pi-peer-agent/README.md`、`pi-plugins-ecosystem/README.md` |
| B（plugin-review 健壮性） | check-portability 超时 180s→600s；失败收敛为**1 条**全局 finding（`pkg:(repo)` + 单行 `status/code + 摘要`，≤200 字符），彻底去掉每包一条的 `portability 机检失败`；支持 `PI_PLUGIN_REVIEW_PORTABILITY_SCRIPT`；selftest 加失败注入 5 断言；刷新基线报告 | `scripts/plugin-review.mjs`、`docs/plugin-review.md`、`scripts/README.md` |
| C（write-guard 热点复核） | **不改代码**：0.4.5（612a412，13:06:35）已修净 30d 里 141 条 sed_inplace 误报；0.4.5 后窗口 `sed_inplace` 3/3 全真、误报 0；剩余 243 条真 `sed -i` 与 not_read/redirect/tee 均属既定语义 | `.pi/plans/plugin-review-fixes-20261218/C-write-guard.md`（无源码改动） |
| D（reload-queue 遥测） | 既有 `state/reload-queue/audit.log` 追加正常路径事件 `tool`/`queued`/`dispatched`/`immediate`（不新增状态根、既有 dropped/dispatch-failed/dispatch-deferred 不变、写失败不阻断）；新增 4 条落盘断言测试（20→24）；README 补环境变量/排障 | `pi-reload-queue/extensions/pi-reload-queue.ts`、`pi-reload-queue/test/pi-reload-queue.test.mjs`、`pi-reload-queue/README.md` |
| 父会话补丁 | ① 拦截分类收紧：`write blocked by write-guard` 只认 `toolName∈{write,edit}`，bash 面只认 `toolName=bash`（消掉 lane C 指出的 bash grep 输出假命中）；selftest 加阴性；cache v3；② `gate.sh` A2 腿改为按 8 包隔离检查，避免并发 lane 文件误伤；③ reload-queue README 去掉触发 prepublish-scan `agent-dir-private` block 的本机路径字面量（改 `<agent dir>` 口径） | `scripts/plugin-review.mjs`、`.pi/plans/.../legs/a1-docs.sh`、`pi-reload-queue/README.md` |

## 2. 验证读数（可复核）

| 命令 | 结果 |
|---|---|
| `bash .pi/plans/plugin-review-fixes-20261218/gate.sh` | 退出 0；`SUMMARY pass=11 fail=0 skip=0`（A1/A2、B1/B2/B3、C1/C2、D1/D2/D3、S1） |
| `bash tools/verify.sh`（在 gate S1 内） | `SUMMARY pass=11 skip=0 fail=0 mode=fast`；prepublish-scan `block=0 advisory=149` |
| `node scripts/plugin-review.mjs --selftest` | PASS（会话抽取 6 + 结构夹具 6 + portability 失败注入 5 断言，含阴性对照） |
| `cd pi-file-write-guard && npm test` | 88 tests / 88 pass / 0 fail |
| `cd pi-reload-queue && npm test` | 24 tests / 24 pass / 0 fail |
| `~/.pi/agent/bin/gateplan check` | 本 plan 无 FAIL/WARN（唯一 WARN 属旧的 `plugin-boundaries-20261218` evidence 缺） |
| 基线报告刷新（`~/.local/state/plugin-review/latest.md`） | portability.error 无；建议 P1=1（write-guard 30d 历史拦截 1333，C 已复核为真命中）、P2=1（reload-queue 遥测待上线后自然消）、P3=2（pi-undo/pi-hub-status 盲区） |
| 独立 reviewer | `VERDICT: PASS-WITH-NOTES`；`P0=0 P1=0 P2=2`；独立重跑 gate 失败 0、对账 1331/1334/842/141/243 全部一致 |

## 3. 边界核对

- 改动面全部在 `expected-paths.txt` 内（14 个修改文件 + 本计划目录）；未改 `package.json`/`registry.tsv`/`catalog.json`/`CHANGELOG.md`；`pi-file-write-guard/**` 0 改动。
- 并发写面零重叠：A（8 README）/ B（scripts+docs）/ C（仅报告）/ D（pi-reload-queue/**）。

## 4. 残项 / 待办

1. **发版待办**：本批 9 个包的 README 与 `pi-reload-queue` 源码领先 npm 同版本内容（semver 未 bump，registry/catalog 未动）。按规则 37 需统一 bump patch 版本 + 更新 `registry.tsv` 状态列 + 刷新 `pi-plugins-ecosystem/catalog.json` + npm publish（建议单独一批做，避免与修复 lane 混）。
2. **reload-queue P2 遥测缺口**：代码已接好，当前生产会话需 `/reload` 后产生首批正常路径事件，下一轮 plugin-review 账本读数应 >0。
3. **reviewer 两条 P2（不阻断）**：① `plugin-review --selftest` 可再加一个 portability「成功样本」断言；② 把 `C-write-guard.md` 内嵌 repro 脚本/首轮快照移入 `evidence/` 便于免重扫复核。
4. **P3 盲区** `pi-undo` / `pi-hub-status`：维持诚实盲区标注（本轮不加新状态根/遥测，另批裁定）。
5. **write-guard 可选后续**：把「临时区/新文件」豁免扩到 `sed -i`/`tee` 目标（覆盖约 87/243 条 sed + 多数 tee-to-/tmp），需单独评审默认语义，本轮不做。
