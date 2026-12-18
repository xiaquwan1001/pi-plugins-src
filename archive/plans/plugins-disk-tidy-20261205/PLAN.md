# 全盘 pi 插件归位（2026-12-05 第三轮）

目标：硬盘上所有 pi 插件/扩展/配套件的**源码唯一物理位置** = `~/pi-plugins/<name>`，
在 `registry.tsv` 登记归类，原位留兼容软链；非插件（数据/评估舱/上游副本）在 registry 注释块里注明「不搬」。

## 全盘扫描结论

扫描口径：`rg -l '@earendil-works/pi-coding-agent'`（排除 node_modules/.git/sessions/backups）、
`rg -l --glob package.json '"pi"\s*:'`、`find ~ -maxdepth 3 -name 'pi-*'`、整盘 `find / -xdev`（排除 /home）。

| 位置 | 性质 | 处置 |
|---|---|---|
| `~/pi-plugins/*`（16 项） | 已登记在册 | 不动 |
| `~/forks/pi-archimedes` | 第二个 clone，含 canonical 仓没有的 2 个分支（已推 fork 远端） | 分支并入 canonical 后删除 |
| `~/pi-hub-suite/{pi-hub,pi-hub-android}` | 自建配套件（PC hub + Android 客户端），两个独立 git 仓，**活跃独立项目、非插件形式** | **留在原位**（曾试搬进 pi-plugins 并登记，用户 2026-12-05 否决，已完整回滚） |
| `~/pi-firefox` | Firefox profile 数据（web-search 有头渲染用），非源码 | 不搬，注释说明 |
| `~/pi-orch-lab` | agents-cron 评估舱，`~/.agents/cron/tasks.json` 三个任务按绝对路径在用 | 不搬，注释说明 |
| `~/work/pi-upstream` | 上游 pi 源码参考副本（origin=earendil-works/pi） | 不搬，注释说明 |
| `/tmp/{psub-pristine,pi-subagents-up,psa-upstream}` | 上游 pi-subagents 临时对照副本（约 520MB） | 属 /tmp，不进仓 |
| `~/.paseo/plugins` | paseo 生态插件，非 pi | 不搬 |
| `~/backups/pi-*` | 备份 | 不搬 |

## 结论（按最终实际执行）

1. [x] `~/pi-plugins/pi-archimedes` 从 `~/forks/pi-archimedes` 本地 fetch 并建本地分支
       `feat/sudo-preauth-ttl-ux`、`fix/sudo-guard-heredoc-infinite-loop`（tree 逐一对齐）→ 删 `~/forks`（9.7MB）
2. [x] pi-hub-suite：先搬入 + 登记，用户否决（活跃独立项目、非插件）→ **已回滚**：物理位置回 `~/pi-hub-suite`，
       registry 三行删除，README/STATE 路径说明还原，`systemctl --user restart pi-hub` 后 `/v1/health` 正常
3. [x] registry.tsv 末尾注释块：全盘非插件 pi 相关目录（pi-firefox / pi-orch-lab / pi-hub-suite / work/pi-upstream / /tmp 副本 / .paseo / backups）
4. [x] `pi-plugins legacy` 跳过 `-` 行：现报 7/7 正常（原 7/14 假红）
5. [x] pi-hub / pi-hub-android 两个仓里 mobile-r3 未提交审计文档按内容各成一个 `docs(plans)` commit
6. [x] `pi-plugins refresh` + `doctor`（13 项全部 0 未提交、接线全 ✓、无漂移）+ `legacy` 7/7 + `build.py --check` 无漂移
