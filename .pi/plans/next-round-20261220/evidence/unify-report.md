# lane u —— 工具统一与能力下沉交付报告（2026-12-20）

根目录：`/home/xuqianhui/pi-plugins`（下文 `file:line` 均相对此根）。本轮只做「同判据/同工具能力收到已有 owner」，
不碰 `pi-taskboard/**`、`pi-peer-agent/**`、`pi-hub/**`；未改任何 `package.json` 版本（`git diff -U0 -- '*/package.json'` 无 version 行）、无 `export *`。
总门禁：`bash .pi/plans/next-round-20261220/gate.sh --lane u` → rc=0（PASS 全部 8 腿）。

## 1. 落地的 6 项下沉/统一

| # | 能力 | 唯一 owner（file:line） | 消费方薄包装 / 调用点 | 行为保持说明 |
|---|---|---|---|---|
| U1 | 文件 mtime 基元（`fileMtimeMs`） | `pi-plugin-kit/src/paths.mjs:112`（`fileMtimeMs(target)`：statSync mtimeMs，缺失/读不到返回 `undefined` 不抛；barrel `pi-plugin-kit/index.mjs` 显式导出） | `pi-session-registry/src/registry.mjs:439`（`fileMtimeMs(full) ?? Date.now()`）、`pi-mailbox/src/gc.ts:90,93,97,123`（同式保「读不到按现在算」）、`pi-file-write-guard/src/config.ts:9,201`（删本地 `fileMtimeMs` 副本，`configFingerprint` 默认参数直接 import kit） | 三份本地 statSync mtime 实现合一；`pi-file-write-guard` 原语义（缺失→`undefined`→fingerprint `"-"`）与 kit 返回值一致；GC 两处保留各自 `?? Date.now()` 兜底，行为不变 |
| U2 | 老件退休审计去重（`auditLegacyOnce`） | `pi-auto-core/src/paths.mjs:115`（按批指纹 `pid:kind:排序 ids` 只落一条 `audit`；`pi-auto-core/index.mjs:14` 导出，`index.d.mts` 同步声明） | `pi-auto-timer/src/store.ts:192,206`、`pi-auto-bg/src/store.ts:166`（删各自本地 `legacyAudited` Set + 函数） | 键含 `pid:kind`，timer/bg 两包 kind 不相交；共享模块级 Set 不改变去重结果 |
| U3 | 等待件条目归属判据（`isOwnWaitingEntry`） | `pi-auto-core/src/waiting.mjs:46`（`origin==="shared"` 或非空且相等 `sessionId`；缺/空 `sessionId` 的 v1 条目不算；`index.mjs:79` 导出） | `pi-auto-core/contract.mjs:198,206`（`describeSession` 直接用，删本地 `isOwnTimer/isOwnBg`）、`pi-auto-timer/src/store.ts:68`（`isOwnTimer` 薄委托）、`pi-auto-bg/src/store.ts:145`（`isOwnJob` 薄委托） | 判据与原 contract/bg 逐字等价；timer 旧写法缺 Boolean 守卫，仅「空串 sessionId 对空串」这一不可达边界收敛为不算归属（见待裁定项） |
| U4 | auto 状态根 opts-aware 解析（`autoRoot(opts)`） | `pi-auto-core/src/paths.mjs:41`（`opts.env.PI_AUTO_AGENT_STATE` 优先，否则 `opts.agentDir || agentDir(opts.env)` + `/state/auto`；无参仍走 `process.env`） | `pi-auto-core/contract.mjs`（`autoRoot(opts)` 薄委托 `paths.mjs`）、`pi-auto-core/src/waiting.mjs:22`（`waitingRoot(opts)` 薄委托） | 无参调用与旧 `paths.autoRoot()` 同式；`contract.mjs` 导出签名 `{env,agentDir}` 保持；`pi-auto/src/contract.mjs` ABI 不变 |
| U5 | 等待件扩展会话 scope/receiving（`createSessionScope`） | `pi-auto-core/src/state.mjs:87`（`selfScope()`/`receiving()`；`index.mjs:31` 导出） | `pi-auto-timer/extensions/pi-auto-timer.ts:34`、`pi-auto-bg/extensions/pi-auto-bg.ts:33`（实例内 fallback 由 `session_start` 更新） | 逐字搬移旧扩展内联实现：无状态 fallback/`unknown`、receiving fail-open `true` |
| U6 | 共享 waker wake 入口（`createSharedWake`） | `pi-auto-core/src/ports.mjs:38`（优先槽上共享 waker，否则 `ownWaker`；`index.mjs:49` 导出） | `pi-auto-boot/extensions/pi-auto-boot.ts:33`、`pi-auto-timer/extensions/pi-auto-timer.ts:35`、`pi-auto-bg/extensions/pi-auto-bg.ts:34` | 与三个扩展旧 lambda `(getSharedWaker() ?? ownWaker).wake(message)` 等价；`pi-auto` 的完整 waker 门面（需 flush/clear/pending/dispose）不动 |

### 文档 / 机检同步

- G5：`tools/boundary-gates.mjs:734-802` 新增 `file-mtime` / `audit-once` / `waiting-owner` / `auto-root` / `session-scope` / `shared-wake` 共 6 条（`capabilities=21 → 27`，legacy 均空，按实现体判，薄委托不命中）。
- `docs/capabilities.md`：`pi-auto-core` 能力描述补新导出（并顺手校正 `AUTO_API_VERSION=3`）；能力表新增 6 行（id 与 G5 一一对应）；§4 补 2026-12-20 lane u 棘轮与阴控说明。
- `docs/ownership.md`：`state/auto` 行根解析 owner 改为 `pi-auto-core/src/paths.mjs#autoRoot(opts)`（contract/waiting 薄委托）；共享运行时槽行补 `createSharedWake(ownWaker)` 口径。
- 阴性控制：新增 `.pi/plans/next-round-20261220/legs/u2-negative.sh`（`git show HEAD:<file>` 注入 10 个旧实现到临时 root，要求 rc=1 且逐条命中 6 个新 id；当前仓要求 `violations=0`）。

## 2. 测试与命令读数（实测）

- 阳性/阴性单测：`pi-plugin-kit/test/file-mtime.test.mjs`（真实 mtime + 缺失 `undefined`）；`pi-auto-core/test/core.test.mjs` 新增 5 例（`autoRoot/waitingRoot` opts、`auditLegacyOnce` 批指纹/异批、`isOwnWaitingEntry` 含空串阴性、`createSessionScope` 有/无状态、`createSharedWake` 共享/回落/清槽）。
- `npm test -w pi-plugin-kit`：tests 75 / pass 75 / fail 0。
- `npm test -w pi-auto-core`：tests 12 / pass 12 / fail 0。
- `npm test -w pi-auto-timer`：tests 27 / pass 27 / fail 0。
- `npm test -w pi-auto-bg`：tests 18 / pass 18 / fail 0。
- `npm test -w pi-auto-boot`：tests 20 / pass 20 / fail 0。
- `npm test -w pi-auto`：tests 141 / pass 141 / fail 0。
- `npm test -w pi-session-registry`：tests 26 / pass 26 / fail 0。
- `npm test -w pi-mailbox`：tests 148 / pass 148 / fail 0。
- `npm test -w pi-file-write-guard`：tests 73 / pass 73 / fail 0。
- `node tools/boundary-gates.mjs g5`：`G5 capabilities=27 violations=0 root=/home/xuqianhui/pi-plugins`。
- `bash .pi/plans/next-round-20261220/legs/u2-negative.sh`：rc=0（g5-repo PASS + g5-negative-rc PASS + 15 条 hit 全 PASS）。
- `node tests/contracts/contract-check.mjs`：`SUMMARY pass=34 fail=0`。
- `npm run typecheck`：rc=0（无输出错误）。
- `bash .pi/plans/next-round-20261220/gate.sh --lane u`：rc=0（report-exists / report-anchors / g5 / contract / no-version-bump / no-export-star / kit-test / typecheck 全 PASS）。

## 3. 盘点后未下沉的候选及理由

1. **`fail` 工具失败返回 1-liner**（`pi-agent-handoff/extensions/parts/tools.ts:48`、`pi-auto-bg/src/index.ts:293`、`pi-auto-timer/src/index.ts:234`、`pi-auto/src/units/session/switch.ts:131` 四处字面量相同）：
   属于宿主 tool result 协议形状（`content/details/isError`），下沉到 L0 kit 会把宿主返回协议塞进通用叶子库；且 TS 侧依赖 `type:"text" as const` 字面量类型，收益（4×1 行）低于跨层耦合/类型风险，保留为待裁定。
2. **`isRecord`**（`pi-file-write-guard/src/readkind.ts:11`、`replay.ts:33` 两份相同；另 `config.ts:93` / `pi-project-rules/src/config.mjs:12` 是排除数组的变体）：
   同名概念存在两种语义（是否排除数组）；强并会改变写保护/规则配置的判定边界，且每份仅 1 行，保留。
3. **CLI `parseArgs`**（`web-search/bin/websearch.mjs:53` vs `pi-project-rules/bin/project-rules.mjs:42`）：
   两者 flag 集合、错误返回形状与帮助文案完全不同，仅名字相同，语义不同不合并。
4. **`pi-auto-core/contract.mjs#bgDeadlineOf` vs `pi-auto-bg/src/store.ts#bgDeadlineAt`**：
   合同只读面故意「缺字段不猜」返回 `undefined`，运行侧按 `startedAt + 默认 6h` 补算；语义不同，保留。
5. **`pi-mailbox/src/paths.mjs#presenceDir` vs `pi-session-registry/src/registry.mjs#presenceDir`**：
   默认根解析已由 registry 唯一 owner 承担；mailbox 的默认参数 `mailboxRoot()` 还带旧 env 弃用警告副作用，路径拼接本身一行，保留薄包装现状。
6. **`pi-auto/extensions/pi-auto.ts#waker` 完整门面**：
   与 timer/bg/boot 的 `createSharedWake` 不同，pi-auto 需要 `flush/clear/pending/dispose` 全量方法并按共享槽动态解析；属于不同能力面，不并入单 wake helper。
7. **`pi-auto` 的 `waitScope`（读 runtime state）vs timer/bg 的 `createSessionScope`（读盘）**：
   数据源（内存 runtime 状态 vs `session-<pid>.json`）与会话切换时序不同，有意保留两份入口，不强行合并。

## 4. 待裁定项

1. `fail` 工具失败返回形状是否允许进 `pi-plugin-kit`（L0）作为 `toolError(text)`；若允许，可在下一轮收口 4 处重复并加 G5 `tool-error` 能力。
2. `isOwnWaitingEntry` 对「empty-string `sessionId` 与 empty-string 相等」按 v1 老条目一律不算处理（与旧 contract/bg 一致；旧 timer 无 Boolean 守卫）。实际调用点 sessionId 恒非空（`|| "unknown"` / 读盘 state），行为无观测差异；如要求逐字保留 timer 旧式可回退为不加 Boolean（但会留下语义漏洞）。
