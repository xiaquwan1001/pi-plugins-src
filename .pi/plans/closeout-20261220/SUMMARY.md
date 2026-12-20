# closeout-20261220 收口摘要（父会话，2026-12-20）

## 结果

- 6 个子代理 lane 全部完成：m1（决策收口+hub 通知）、m2（wake Phase 1 硬化）、m3（版本漂移准备）、m4（taskboard 回调）、m5（自动状态框架草案）、m6（D1 隔离演练）。
- `bash .pi/plans/closeout-20261220/gate.sh`：`pass=6 fail=0`。
- `bash .pi/plans/wake-mechanism-r1/gate.sh`：`pass=3 fail=0`；`gateplan check` FAIL=0。
- `bash tools/verify.sh`：`SUMMARY pass=14 skip=0 fail=0 mode=fast`。
- `bash tools/verify.sh --tests`：`SUMMARY pass=28 fail=0 skip=0 mode=tests`（含 G3；pi-taskboard 163、handoff 155（+6 skip）、plugin-kit 75、ecosystem 23）。
- `bash tools/verify.sh --content`：`SUMMARY pass=15 skip=0 fail=0 mode=fast`（29/29 包内容与 npm tarball 一致）。
- `pi -p --no-session 'printf ok'` → `ok`（rc=0）。

## 发布与安装

- 发布 14 包并安装/回填：
  - 版本漂移主批：`pi-auto-core@0.4.0`、`pi-auto-bg@0.2.1`、`pi-auto-boot@0.1.1`、`pi-auto-timer@0.2.1`、`pi-auto-lease@0.2.1`、`pi-auto-unattended@7.4.1`、`pi-agent-handoff@0.14.1`、`pi-mailbox@0.14.1`、`pi-taskboard@0.4.1`。
  - 内容漂移补发：`pi-file-write-guard@0.6.1`、`pi-session-registry@0.1.8`、`pi-plugin-kit@0.6.12`、`pi-peer-agent@0.7.1`、`pi-plugins-ecosystem@0.3.26`。
- 宿主 `~/.pi/agent/settings.json` 同步 11 个已装插件版本；`~/.pi/agent/npm` 安装验证版本一致；`npm ls pi-auto-core` 全部 dedupe 到 0.4.0。
- `catalog.json` / `registry.tsv` / `README.md` / `sessions.md` 已回填；`contract-check` 34/0、`G5` violations=0。

## 关键修复

- m2 引入的 `wake-offline.mjs` 内联 `crypto.createHash` → 父会话改走 `pi-plugin-kit#sha256Hex`，G5 复绿（`capabilities=27 violations=0`），gate m3 回填 rc=0。
- `pi-plugins-ecosystem` 两个测试硬编码 `pi-mailbox@0.14.0` → 改为从 catalog 动态取版本，23/23 通过。
- 修复 registry 用例计数：taskboard 124→163、handoff 154→155、plugin-kit 73→75。

## 跨仓 / 任务板 / 草案

- hub 通知已落盘：`/home/xuqianhui/pi-hub/.pi/plans/keepalive-impl-r1/NOTICE-wake-restart.md`（机制完成后由 hub 侧跑 update 脚本，自动拉起中断会话；plugin 侧未重启 hub）。
- D1 隔离演练 rc=0：`.pi/plans/d1-drill-20261220/REPORT.md`（正控 1 次 resume；阴控重复投递 0、已 live 0 POST、opt-in 关 0 调用、inactive/handedOffTo/unknown 0 POST；生产未触碰）。残余：hub 本地源码未实现 `resumeOnly:true`，h6 PROTOCOL 文档未同步。
- 任务板 `t-20261219-eb8d38` 已 `done`（gate pass）。
- 全局自动状态框架草案：`.pi/plans/auto-state-framework-20261220/{PLAN.md,FRAMEWORK.md}`。
