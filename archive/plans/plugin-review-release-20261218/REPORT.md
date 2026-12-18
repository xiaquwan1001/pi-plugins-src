# REPORT —— plugin-review 修复批发版（2026-12-18）

> 结论：9 包新版本已发布到 npm（registry 版本 + `--content` 16/16 逐字节一致），tag + 双远端 main 同步；`tools/verify.sh --tests` 全绿。

## 1. 发布清单（9 包）
| npm 包 | 版本 | 内容 |
|---|---|---|
| pi-session-integrity | 0.10.1 | README 排障章节（doc-only） |
| pi-mailbox | 0.12.1 | README 排障章节（doc-only） |
| pi-auto-unattended | 5.3.1 | README 排障章节（doc-only） |
| pi-undo-stack | 0.1.7 | README 环境变量说明（doc-only） |
| pi-plugin-kit | 0.6.2 | README 限制/排障（doc-only；消费方仍 pin 0.6.1，无需 repin） |
| pi-hub-status | 0.2.1 | README 排障章节（doc-only） |
| pi-peer-agent | 0.5.1 | README 排障章节（doc-only） |
| pi-plugins-ecosystem | 0.3.5 | README env/limits/排障 + catalog 刷新 9 包版本 + 自版本 |
| pi-reload-queue | 0.2.1 | 正常路径 audit 事件（tool/queued/dispatched/immediate）+ 4 落盘断言测试（20→24）+ README env/排障 |

## 2. 提交与 tag
- 修复批：`3492efa`
- 复核 P2 收口：`be50a79`（plugin-review selftest +2 成功样本断言、写门 repro 进 evidence、sessions.md refresh）
- 发版预提交：`eda091f`（9 包 package.json/CHANGELOG、ecosystem catalog/tests、registry.tsv、README.md）
- 公开面修复：`276d0dc`（plugin-review 去内部计划路径/本机账户名，公开快照 `block=0`）
- tag（9 个；本地未推送版本上重建后推）：`pi-session-integrity@0.10.1` `pi-mailbox@0.12.1` `pi-auto-unattended@5.3.1` `pi-undo-stack@0.1.7` `pi-plugin-kit@0.6.2` `pi-hub-status@0.2.1` `pi-peer-agent@0.5.1` `pi-plugins-ecosystem@0.3.5` `pi-reload-queue@0.2.1`
- 双远端：origin + ustc 的 HEAD 与 9 tag 同步（`git-dual-push`），公开快照扫描 `block=0 advisory=82`。

## 3. 验证读数
| 检查 | 结果 |
|---|---|
| `bash tools/verify.sh --tests`（lane R 预发版） | `SUMMARY pass=13 skip=0 fail=0 mode=full` |
| `bash scripts/check-release-face.sh --offline` | `SUMMARY pass=20 fail=0 skip=0 mode=offline` |
| `node scripts/check-catalog.mjs` | PASS（16 workspace 一致） |
| `npm-pub publish -w <9 包>` | 9/9 返回 `+ <pkg>@<ver>` rc=0（含 202 排队处理） |
| 版本落地复核 | 9/9 `npm-pub view <pkg> version` == 新版本 |
| `bash scripts/check-release-face.sh --content` | `SUMMARY pass=17 fail=0 skip=0 mode=content`；16/16 内容一致、0 漂移 |
| `pi-plugins check` | 无漂移（rc=0） |
| `plugin-review --selftest` | PASS（含 success sample 2 断言） |

## 4. 回填与残项
- 已回填 `~/.pi/agent/settings.json` 的 `extensionChangelogVersions`（6 个已加载包：pi-auto 5.3.1 / pi-mailbox 0.12.1 / pi-session-integrity 0.10.1 / pi-undo 0.1.7 / pi-reload-queue 0.2.1 / pi-peer-agent 0.5.1）。
- 残余：`reload-queue` 新遥测事件需生产会话 `/reload` 后产生；下一轮 plugin-review 复读确认账本读数 >0。

## 5. 机制部署复核（不推后）

- 首次用 systemd 跑新 `plugin-review.service` 时 `check-portability` 报 `spawnSync npm ENOENT`（systemd 默认 PATH 无 pi 自带 node/npm）：已把 unit 改为 `Environment="PATH=/home/xuqianhui/.local/share/pi-node/current/bin:..."` + 用该 node（v26）执行；重跑 `systemctl --user start plugin-review.service` → `Result=success`、`portabilityError=null`、结构 findings=0；报告建议降为 P1=1（write-guard 历史拦截，已研判真命中）/ P2=1（reload-queue 遥测待上线）/ P3=2（盲区）。
