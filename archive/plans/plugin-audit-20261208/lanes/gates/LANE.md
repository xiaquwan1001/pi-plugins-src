# lane gates — R1.1 门基线回绿 + C19 单元渲染 + CI 接门

## ① 边界
改动只在 `.pi/plans/monorepo-20261206/**`、`pi-mailbox/bin/contract-check.mjs`、`.github/workflows/ci.yml`；
另补一个**仓外**快照文件 `~/backups/monorepo-20261206/pi-auto.files`（旧基线缺它，gate 一直红）。
未碰 README.md / registry.tsv / settings.json / 别的 lane 文件；未 git add/commit、未 bump version。

## ② 改动清单
- `.pi/plans/monorepo-20261206/gate.sh:29` `PKGS` 去掉 12-07 退役的两个 session 插件（目录已 rm，职责并入 pi-session-integrity）。
- `gate.sh:30-40` 新增 `retired_pkgs()`：**快照里有 .files、工作树里没有目录 ⇒ 整包 deliberately_removed**，A 段只出 SKIP（`A:files/A:blob:<pkg>`），不写死包名，下次再退役自动生效；理由注释在 :30-32。
- `gate.sh:54` `pi-wechat-gateway) echo '^src/mailbox\.ts$'`（0.5.0 按设计整文件删除，见其 CHANGELOG `## Unreleased`）；同时删掉 `deliberately_removed` 里两个退役包的死分支（函数只对 PKGS 调用）。
- `gate.sh:62` `INSTALLED` 去掉退役包；`:107` `A:history` 改为数提交图里的 `Add '<pkg>/'` 导入合并（9 条，含退役——历史不许改写，不数当前 PKGS）；`:118` settings 文案 6 条。
- `.pi/plans/monorepo-20261206/pkgjson-expected/pi-wechat-gateway.json` 只改 `description`（0.5.0 删 mailbox 投递，措辞从 "pi-mailbox is optional" 改为 "Does not depend on pi-mailbox"）；其余字段逐字未动。
- `pi-mailbox/bin/contract-check.mjs:31` 头注释登记 C19；`:794-860` **C19**：假 node `/nonexistent-node/bin/node` + 假包根 `/nonexistent-pkg-root/pi-wechat-gateway` 直接调 `renderUnit()`（不 spawn systemd），断言 ①无 `@…@` 残留 ②`ExecStart=<node> <包根>/bin/pi-wechat-gateway.mjs run`（.mjs 结尾、不是 src/main.ts）③`RestartPreventExitStatus` 同时含 3 与 78 ④仓库模板本身只含 `@NODE@/@PKG_ROOT@/@BIN@`、不含 `/home/` 或 `7890`；`:862` 注册为 C19 ⇒ SUMMARY 编号 C1–C19 连续。
- `.github/workflows/ci.yml:30` 新 step `bash .pi/plans/plugin-audit-20261208/gate.sh --lane gates --fast`（注释写了为什么选 lane 门：本批 A 段不变量聚在一处含 C19；--fast 不重复 matrix 已跑的逐包测试）。
- `~/backups/monorepo-20261206/pi-auto.files`（53 行，仓外）：`git ls-tree -r --name-only "$(git log --merges --format='%H %s'|grep -F "Add 'pi-auto/'"|head -1|cut -d' ' -f1)^2" | sort`（与其它包 `.files` 同法：导入提交 `^2` 的文件清单）。

## ③ 验收读数
- `PI_AGENT_DIR=<改前 settings 副本> MONOREPO_ALLOW_DIRTY=1 bash .pi/plans/monorepo-20261206/gate.sh` → **rc=0**，`SUMMARY pass=31 fail=0 skip=5 fast=0`（含 D:ci YAML 解析、C:contract、逐包 pack）。
- `PI_AGENT_DIR=<同上> bash .pi/plans/plugin-audit-20261208/gate.sh --lane gates` → **rc=0**，`SUMMARY pass=7 fail=0 skip=0`。
- `node pi-mailbox/bin/contract-check.mjs` → **rc=0**，`SUMMARY pass=19 fail=0`（C19 PASS）。
- `bash .pi/plans/plugin-audit-20261208/gate.sh --lane gates`（**live** settings）→ rc=1，`SUMMARY pass=6 fail=1`；唯一红项见 ④。
- CI 形态（`MONOREPO_SNAPSHOT=/tmp/no-such-dir … --lane gates --fast`）→ 快照缺失时 A 段诚实 SKIP，无新增红项（rc=1 仍只因 ④ 的本地 settings）。

## ④ 阴性控制（改坏 → 红 → 还原 → 绿，命令与两次退出码）
1. C19：`sed -i 's|^ExecStart=@NODE@ @BIN@ run$|ExecStart=@NODE@ @BINX@ run|' pi-wechat-gateway/systemd/pi-wechat-gateway.service`
   → `node pi-mailbox/bin/contract-check.mjs` **rc=1**（`FAIL C19 … 渲染后仍有占位符 @BINX@`，`SUMMARY pass=18 fail=1`）；`cp /tmp/unit.orig` 还原 → **rc=0**（`pass=19 fail=0`）。
2. 快照缺失：隔离 B:registry（`PATH` 去掉 `~/bin`，无 pi-plugins CLI ⇒ 该条 SKIP）+ `MONOREPO_SNAPSHOT=/tmp/snap-neg MONOREPO_ALLOW_DIRTY=1 bash .pi/plans/monorepo-20261206/gate.sh --fast`
   全快照 → **rc=0**（`pass=17 fail=0`）；`mv /tmp/snap-neg/pi-auto.files` 移走 → **rc=1**（`FAIL A:files:pi-auto 缺快照 …/pi-auto.files`，`pass=16 fail=1`）；移回 → **rc=0**（`pass=17 fail=0`）。

## ⑤ 跨 lane / 风险
- **live settings 下 `FAIL B:registry drift README.md` 不属本 lane**：`switch` lane 把 `~/.pi/agent/settings.json` 的 pi-subagents 换成 `/home/xuqianhui/work/pi-subagents-7db673d4`，而 `README.md:91`（"settings.json 的 packages（11）" 那行）是 `build.py` 按**live settings** 生成的（diff 只有这一行不同）⇒ 需 docs lane 的 `pi-plugins refresh`（或 switch 回退）才回绿；README.md/registry.tsv 是 docs lane，settings.json 是 switch lane，我未越界改。
- `pi-auto.files` 在仓外、不进 git：新机器仍走「无快照 ⇒ A 段诚实 SKIP」（与既有语义一致，不是新豁免）；重构基线需重跑上面那条 `git ls-tree`。
- `retired_pkgs` 依赖快照目录：CI 无快照 ⇒ 退役包连 SKIP 都不出，也不 FAIL（已按 CI 形态验过）。
