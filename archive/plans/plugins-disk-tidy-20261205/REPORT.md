# 全盘 pi 插件归位 — 执行报告（2026-12-05）

## 数字结论

| 项 | 结果 |
|---|---|
| 全盘扫描出的 pi 插件/配套件源码位置 | 16 处（`~/pi-plugins` 内 13 登记项 + `~/pi-hub-suite` 2 个独立项目 + `~/forks/pi-archimedes` 1 个重复 clone） |
| 归档进 `~/pi-plugins` | 0（pi-hub-suite 曾搬入后按用户意见回滚） |
| 消除的重复 clone | 1（`~/forks/pi-archimedes` 9.7MB，2 个分支先并入 canonical） |
| `pi-plugins doctor` | 整体正常：13 项目 0 未提交、10 条 settings.json 接线全 ✓、产物无漂移 |
| `pi-plugins legacy` | 7/7 正常（修掉 `-` 行假红，原报 7/14） |
| `pi-plugins check` | 无漂移 |

## 做了什么

1. **`~/forks/pi-archimedes` → 并入 `~/pi-plugins/pi-archimedes` 后删除**
   `feat/sudo-preauth-ttl-ux`（ed73c30）、`fix/sudo-guard-heredoc-infinite-loop`（4188228）本地 fetch 建分支，
   tip 与 tree 逐一比对一致；forks 工作区干净、无 stash、无未跟踪文件；删除后分支仍在 canonical 仓。
2. **pi-hub-suite 留在 `~/pi-hub-suite`（活跃独立项目，非插件）**
   曾在第一版搬进 `~/pi-plugins/pi-hub-suite` 并登记「配套工具」，用户指出该项目活跃且已非插件形式 → 完整回滚：
   物理目录回原位、registry 三行删除、suite README/.pi/memory/STATE.md 路径说明还原、pi-hub 服务重启后 doctor 正常。
   仅保留一条 registry 注释说明「非插件、不登记、不搬」。
3. **两个活跃仓的未提交审计文档按内容各提交一 commit**
   `pi-hub`：4cdcf41；`pi-hub-android`：6a22e76（mobile-r3 审计/收尾清单）。
4. **registry.tsv 增「硬盘上其它 pi 相关目录（非插件）」注释块**：pi-firefox（Firefox profile 数据）、
   pi-orch-lab（agents-cron 评估舱，3 个任务按绝对路径在用）、pi-hub-suite、work/pi-upstream（上游源码参考副本）、
   /tmp 上游 pi-subagents 临时副本（~520MB）、.paseo/plugins（别的生态）、~/backups/pi-*。
5. **`pi-plugins legacy` 修假红**：跳过 `legacy=-` 的行，`checked-bad/checked` 才是真数字（回滚后 7/7）。

## 未动（附理由）

- `~/pi-firefox`：Firefox profile 数据（151MB），web-search 有头渲染/browserfetch 按 `~/pi-firefox/profile` 读，不是源码。
- `~/pi-orch-lab`：`~/.agents/cron/tasks.json` 里 3 个任务按绝对路径 `projectDir` 在跑（30 次成功记录），搬动会打断。
- `~/work/pi-upstream`：上游 pi 源码只读副本（origin=earendil-works/pi）。
- `~/.paseo/plugins`、`/tmp/psub-pristine` 等：非 pi 生态 / 属 /tmp。
