# LANE kit — D5.1：pi-plugin-kit + 四个包迁移（gate rc=0）

## ① 边界
新建 `pi-plugin-kit/**`；只改根 `package.json`/`package-lock.json`（加 workspace）、`pi-auto/**`、`pi-agent-handoff/{package.json,CHANGELOG.md}`、`pi-file-write-guard/**`、`pi-session-integrity/**`（未拆 core.mjs）。未 git add/commit/stash、未 bump version、未发布；`npm install` 只跑一次（有 timeout）。未碰 `pi-agent-handoff/extensions/**`（switch 在途；本 lane 边界只到 `src/**`）、未碰 `pi-mailbox/**`。

## ② 改动清单
- `pi-plugin-kit/index.mjs:21/35/51/79/97/116/129/141/153` 九个导出（`agentDir`/`readJson`/`writeJsonAtomic`/
  `rotateLog`/`procStart`/`pidAlive`/`shellQuote`/`once`/`localDate`）：零宿主 import、零状态；JSDoc 写失败口径
  （一律不抛；读/写/轮转失败 `undefined`/`false`；`pidAlive` 无 `/proc` = 无法证明存活）。v0.1.0，`exports` = `.`；
  `test/kit.test.mjs` 10 例（含「原子写不留 .tmp」「轮转只留 .1」）。
- `pi-auto/src/kit/paths.ts:21-38,67-80` 变薄层：`agentDir`/`localDate`/`shellQuote` 直出 kit，`procStartTime` =
  kit `procStart` 别名；`readJson` 保留本包契约（失败=`null`）；`audit` 轮转改调 `rotateLog(file, 2 MiB)`
  （阈值常量留本包，不 import mailbox）。`state.ts:24` 只改注释来源。
- `pi-file-write-guard/src/config.ts:9,143-145` `resolveAgentDir` → `agentDir(env)`；默认值/cache/legacy 键未动。
- `pi-session-integrity/core.mjs:21,70-73,177-181` env 兜底交给 kit；`procStartTime(pid)` = `procStart(pid) ?? null`（保留「读不到=null」）。`extensions/session-guard.ts:67-79,101` 新增 `ensureKitRuntime()`：
  内容寻址副本在 agentDir 下离开包目录，把 kit 的 `index.mjs`+`package.json` 复制到副本旁 `node_modules/pi-plugin-kit`
  （否则裸 import 解析失败）；扩展逻辑/文案未动。`test/reload-cache.test.mjs:93-98` 临时包树加 kit 软链。
- 四包 `dependencies: {"pi-plugin-kit": "0.1.0"}`（精确 pin）；四包 CHANGELOG 各加 `## Unreleased`「内部…行为不变」。

## ③ 验收读数
- `npm install --no-audit --no-fund`（timeout 300s）→ **rc=0**（`added 2 packages`）。
- `bash .pi/plans/plugin-audit-20261208/gate.sh --lane kit` → **rc=0**，`SUMMARY pass=10 fail=0 skip=0 fast=0 lane=kit`；
  `pi-auto 54 / pi-agent-handoff 60 / pi-file-write-guard 71 / pi-session-integrity 34` 全 pass。
- `npm test -w pi-plugin-kit` → **rc=0**（10/10）；根 `npm run typecheck` → **rc=0**。

## ④ 阴性控制（改坏 → 红 → 还原 → 绿）
1. 原子写 `renameSync`→`copyFileSync`：`npm test -w pi-plugin-kit` **rc=1**（不留 `.tmp` 红）→ 还原 **rc=0**。
2. 轮转目标改 `${file}.2`：kit 测试 **rc=1**（只留 `.1` 红）→ 还原 **rc=0**。
3. `pi-auto/src/kit/paths.ts` 回流 `readFileSync("/proc/self/stat")`：gate `--lane kit --fast` **rc=1**
   （`FAIL A:kit 之外无 /proc stat 解析`，pass=5 fail=1）→ 还原 **rc=0**（pass=6 fail=0 skip=1=--fast）。
4. 删 write-guard 的 `dependencies`：gate `--lane kit --fast` **rc=1**（`FAIL A:dep:pi-file-write-guard → kit`）→ 还原 **rc=0**。
5. `ensureKitRuntime` 直接 return：`node --test --test-name-pattern="登记 claim" pi-session-integrity/test/e2e-rpc.test.mjs`
   **rc=1**（真 pi 起不来，claim 心跳 30s 超时）→ 还原 **rc=0**（pass 1/fail 0）。
6. 还原均 `diff` 备份确认字节一致（`RESTORE-OK`）。

## ⑤ 跨 lane / 风险
- **handoff 只加依赖、函数迁移未做**：本 lane 边界是 `pi-agent-handoff/src/**`，该目录尚未创建；用 kit 必须改 `extensions/pi-agent-handoff.ts`（不属本 lane，且 switch 正改它）。留给 split-handoff（D5.4）抽 `src/config.ts` + `src/last-handoff.ts` 时改用 kit。本 lane 唯一未完成项，未越界补刀。
- kit `agentDir` 统一 `os.homedir()` 兜底（write-guard 原为 `env.HOME || "/root"`）：`HOME` 未设置的极端环境路径会不同（见 kit README）。
- session-integrity runtime 副本旁挂 `node_modules/pi-plugin-kit`（两份小文件）；`/proc` 判活只在 kit 实现。
