# lane: split-handoff（D5.4）—— 入口只装配 + 文案；配置/状态机/brief 外移

## ① 边界
只改 `pi-agent-handoff/**`：`extensions/pi-agent-handoff.ts`、新建 `src/{config,last-handoff,brief}.ts`、
`package.json`(files + `src`)、`tsconfig.json`(include + `src`)、新增 `test/last-handoff.test.mjs`。
未改 `extensions/pi-subagents-support.ts`（switch lane 的）、`test/handoff.test.mjs`、`test/support.test.mjs`
（断言一条没放宽）。

## ② 改动清单
- `extensions/pi-agent-handoff.ts`：555 → **374 行**。L95 `createLastHandoffStore(LAST_HANDOFF_FILE)`；
  L102/L107 只剩 `readConfig()` / `saveBrief()` 两个包装（导出面 `Object.keys` 与拆分前逐项相同）；
  L62 再导出 `isBootSession`；L327 回滚 `lastHandoff.stamp(previousHandoff.at, previousHandoff.sessionId, cwd)`；
  L370 `session_start` 改 `lastHandoff.adopt(ctx.cwd)`。tool/command/事件的判据与文案逐字未动，
  仅把 helper 调用换成 store 方法（`clock/sameSessionAt/snapshot/stamp/at`）。
- `src/config.ts`(90)：`HandoffConfig`(L25)+`DEFAULTS`(L35)+`readConfig(file)`(L48)+环境口径
  `inChildProcess`(L61)/`isBootSession`(L83)/`unattended`(L88)；读失败=默认值，不抛。
- `src/last-handoff.ts`(115)：`DEBOUNCE_MS`(L17)/`SAME_SESSION_WINDOW_MS`(L19)/
  `createLastHandoffStore`(L58)→`at/clock/adopt/stamp/snapshot/sameSessionAt`；**落盘改 `writeJsonAtomic`**
  (tmp+rename)，回滚删记录仍 `rmSync`（`at===0` 只删本 cwd 那条）。
- `src/brief.ts`(60)：`MAX_BRIEF_BYTES`(L14)、`buildKickoff`(L28)、`saveBrief(briefDir,…)`(L36)。
- `test/last-handoff.test.mjs`(187 行，10 例)：原子写（inode 变 + 无 `.tmp` 残留）、写不进去不毁旧记录、
  cwd 判据（别人的记录不挡也不删）、回滚快照 at+sessionId 一起还原、30 min 窗与环境覆盖、坏记录/缺文件。

## ③ 验收读数
- gate `--lane split-handoff` → **rc=0**：`PASS A:handoff 入口变薄/状态文件模块/无半截写/test`，`pass=4 fail=0`。
- `npm test -w pi-agent-handoff` → **rc=0**，`tests 70 / pass 70 / fail 0`（原 60 + 新 10）。
- `tsc -p pi-agent-handoff/tsconfig.json` → rc=0；根 `npm run typecheck` → rc=0；包内 `npm pack --dry-run`
  → 含 `src/{brief,config,last-handoff}.ts`（`total files: 10`）。
- 阴性控制 1（原子写）：`src/last-handoff.ts` 的 `writeJsonAtomic(file, …)` 换 `fs.writeFileSync(file, …)`
  ⇒ `node --test test/last-handoff.test.mjs` **rc=1**（2 红：inode 未变、写不进去也毁记录）→ 还原 **rc=0**。
- 阴性控制 2（回滚）：入口 L327 改 `lastHandoff.stamp(Date.now(), undefined, ctx.cwd)` ⇒
  `node --test test/handoff.test.mjs` **rc=1**（3 红，含「取消回滚把 sessionId 一起还原」）→ 还原 **rc=0**（70 pass）。
- 阴性控制 3（类型面）：往 `src/brief.ts` 塞 `const _p: number = "x"` ⇒ `tsc -p pi-agent-handoff` **rc=2** → 还原 **rc=0**。

## ④ 跨 lane / 风险
- 跨 lane（未改，需 gates/docs lane 收）：`pkgjson-expected/pi-agent-handoff.json` 的 `files` 要加 `"src"`
  （否则 mono 门 `A:blob:pi-agent-handoff` 红；该基线本就还没收 kit lane 加的 `dependencies`）；
  `CHANGELOG.md` 的 `## Unreleased` 留给 docs lane。
- 风险：`readConfig` 现在把「文件内容就是 `null`」也当没配置（旧实现会在 try 外抛 TypeError，文档一直写
  never throws ⇒ 收敛到文档口径，无测试覆盖此输入）。brief 归档仍普通 `writeFileSync`（只作审计、从不读回）。
