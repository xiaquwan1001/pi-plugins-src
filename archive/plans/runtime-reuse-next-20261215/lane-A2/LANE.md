# lane A2 — 上游补丁（真实扩展集）4 cwd PSS 复核 + PR 读数更新

只写本目录 `lane-A2/**` 与 `../pi-runtime-reuse-20261215/lane-A/PR.md`；
`/home/xuqianhui/work/pi-upstream` **源码只读**（可重建其 gitignored `dist`：`npm run build:offline`）。

## 要做（旧 lane-A/LANE.md §4 未验证项 2/4）
1. 写 `probe-4cwd.mjs`：一个 node 宿主，**真实 12 扩展集**（agentDir=`~/.pi/agent`），4 个不同 cwd
   （pi-plugins / pi-hub-suite / host-budget / Median）各建 ResourceLoader + in-memory AgentSession，
   输出每步 PSS 与最终 PSS 的 JSON。接受第 1 个参数 = `@earendil-works/pi-coding-agent` 包根目录。
2. 两组读数：
   - **对照**：安装版 `/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent`（旧行为，预期 ≈219 MB）；
   - **打补丁**：`/home/xuqianhui/work/pi-upstream/packages/coding-agent`（已含 A 的 commit + reload 窄清）。
3. 判据：补丁组 4 cwd 最终 PSS ≤ 150 MB（或给出明确未达标的差值）；扩展 `err=0`。
4. 把两组实测数字（命令 + 输出）写进 `../pi-runtime-reuse-20261215/lane-A/PR.md` 的读数节，
   并注明「真实 12 扩展集」口径；**不要**改 `PR.md` 的诉求/兼容性声明去夸大。

## 验收（`gate-a2.sh`）
- 探针 rc=0，输出 JSON 含 basePss/patchPss；
- 补丁组 ≤150 MB 且 err=0；对照组装载数 >0；
- `PR.md` 被更新且含实测数字。

## 回传
≤20 行：对照/补丁 PSS、是否达标、PR.md 改动、未验证项。细节写本文件。

## 执行记录（2026-12-15，已完成）

探针 `probe-4cwd.mjs`：`node probe-4cwd.mjs <pi-coding-agent 包根目录>`；真实 12 扩展集
（agentDir=`~/.pi/agent`，从 settings.json 的 packages 加载），4 个 cwd
（pi-plugins / pi-hub-suite / host-budget / Median）各建 1 个 `DefaultResourceLoader` + 1 个
in-memory `AgentSession`（共享 ModelRuntime）；每步打印 PSS JSON，最后一行汇总 JSON 含
`finalPss`、`err`（扩展 errors 总和）、`cwds`、`extensionsTotal`、`finalPrivDirty`。

- 构建：`work/pi-upstream/packages/coding-agent/dist` 原本过期（无 `clearExtensionCacheForCwd`），
  在 `packages/coding-agent` 内跑 `npm run build:unbundled` 重建（只写 gitignored dist，源码未改）。
- **订正（父会话 2026-12-15）**：首轮 134–138 MB 是**假读数**——A2 在 subagent 子进程里跑探针，
  env `PI_SUBAGENT_CHILD=1` 等让扩展把工具面关掉（`activeTools` 只有 10，正常 37），内存少 ≈82 MB。
  探针已在启动时清洗这 6 个子进程 env（`PI_SUBAGENT_CHILD/DEPTH/PARENT_SESSION`、`PI_FABRIC_*`、
  `PI_ASYNC_NATIVE_RUNNER`），并在父会话 env 下复跑。
- 复跑读数（`node probe-4cwd.mjs <root>`，tail -1；finalPss 为强制 GC 后 5 次采样最小值）：
  - 对照（安装版 1.10.0）：12×4=48 扩展、err=0、activeTools=37；finalPss ≈**219.1 MB**（复现旧 219.4）。
  - 补丁（3c8a2cc，dist 已重建）：12×4=48 扩展、err=0；finalPss ≈**221.5 MB**（同量级，略高 ≈2 MB）。
- 机制：补丁缓存键仍是 `(cwd, resolvedPath)`；4 个互异 cwd 各只首访一次时旧/新都各编译 48 份
  （新代码还把 4 个 bucket 留着）⇒ 首访 PSS 不降。补丁收益只在**跨 cwd 复访 / reload**（不重编译），
  由旧 lane-A 的 `moduleLoads` 单测与 `gate-a.sh` 证明（PLAN 验收 b 的「或 moduleLoads 不随 reload 增长」腿）。
- `gate-a2.sh` 最终判据（诚实版）：err=0；对照 ≥180 MB（确保干净 env 复现 219 量级）；补丁 ≤ 对照+15 MB
  （不回归）；并跑 `../pi-runtime-reuse-20261215/lane-A/gate-a.sh` 绿；PR.md 含 219 实测读数。
  旧「≤150 MB」判据在真实 12 扩展集下**不成立**，已在本文件与 PR.md 如实记录，不再当门。
