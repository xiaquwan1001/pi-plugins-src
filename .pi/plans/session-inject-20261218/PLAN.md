# session-inject-20261218 PLAN —— L1 `pi-session-inject`：消息注入的唯一服务面 + 库函数，迁 5 个 legacy 调用点

**最后核实**：2026-12-18｜**状态**：active
**BASE** = `0f4fa6d`｜**扁平**：1 层（A → B 串行；不设 lane-lead）

## 背景与口径

上一轮（`capability-ownership-20261218` + `session-registry-20261218`）已锁定分层：L0 基元归 `pi-plugin-kit`，
L1 toolkit 按「零依赖库 + 运行时服务（如有）」拆出。`pi-session-registry` 已完成；本轮建 **`pi-session-inject`**：

- **服务面**：向会话注入消息（`sendUserMessage` 的唯一调用面）——任何插件不再自己直接调宿主 `pi.sendUserMessage`，
  只负责「何时、对谁、注入什么文本」的编排。
- **库函数面**：纯 `.mjs` + `.d.mts`，零 runtime 依赖、无宿主 import、不注册 tool/command/事件，只导出函数与常量。
- 用户裁定（2026-12-18）：先提供服务功能、注册库函数（本包即此形态），G5 `message-inject` 的 owner 从空改为本包，
  5 个 legacy 调用点在 B 批次迁完后**清空**。

## 锁定的接口（A 建、B 接；不许改名）

新 workspace 包 `pi-session-inject`（version `0.1.0`，exports `"."` → `./src/inject.mjs`、`"./package.json"`；
**无** `pi.extensions`、**无** `extensions/`、不进 `settings.packages`；dependencies 空、无 peerDependencies）。
包内文件：`src/inject.mjs`、`src/inject.d.mts`、`test/inject.test.mjs`、`README.md`、`CHANGELOG.md`、`LICENSE`、`tsconfig.json`、`package.json`。

**`src/inject.mjs` 必须导出（`INJECT_API_VERSION = 1`）**：
- 常量：`INJECT_API_VERSION = 1`、`DELIVER_MODES = Object.freeze(["steer", "followUp"])`、`COMMAND_PREFIX = "/"`
- `normalizeInjectOptions(options)`：校验并裁剪注入选项，只认 `{ deliverAs?, expandPromptTemplates? }`：
  - `options` 为 `undefined`/`null` ⇒ 返回 `undefined`；
  - `deliverAs` 给了就必须 ∈ `DELIVER_MODES`，否则抛 `TypeError`（不静默丢）；
  - `expandPromptTemplates` 给了就必须是 boolean，否则抛 `TypeError`；
  - 其余未知键忽略（不抛，兼容宿主未来字段）；结果无键 ⇒ 返回 `undefined`；否则返回**新对象**（不持有调用方引用）。
- `injectUserMessage(target, content, options?)`：
  - `target` 必须有函数 `sendUserMessage`，否则抛 `TypeError`（fail-fast，不静默 no-op）；
  - `content` 原样透传（允许 string 或宿主注定的结构对象，不做任何改写/拼接/标签包装——标签与合批仍归 kit `mergeBatch`/调用方编排）；
  - `options` 走 `normalizeInjectOptions`；规范化结果为 `undefined` 时**用单参数**调 `target.sendUserMessage(content)`，否则 `target.sendUserMessage(content, normalized)`；
  - **返回宿主原返回值**（可能是 `undefined` 或 thenable；本库不 await、不吞错）。
- `tryInjectUserMessage(target, content, options?)`：同步 try/catch 包装，返回
  `{ ok: true, result }` 或 `{ ok: false, error }`；**只接同步抛错**（宿主 `sendUserMessage` 返回 thenable 时原样放进 `result`，
  由调用方决定是否接 reject；文档写明这个诚实边界）。
- `injectCommand(target, command, options?)`：
  - `command` 必须匹配 `/^\/[\w-]+/`（否则抛 `TypeError`，防止把普通文本走命令通道）；
  - `expandPromptTemplates` 缺省强制 `true`（显式传 `false` 也拒绝：命令通道必须展开模板），其余同 `injectUserMessage`；
  - 返回宿主原返回值。
- `isStaleContextError(error)`：`/stale after session replacement or reload/i.test(String(error))`（与
  `pi-mailbox/src/delivery.ts` 现判据逐字同式；B 可让 mailbox 转出调用，但本库不依赖 mailbox）。

**行为/边界约束**：
- 不做「何时注入」的决策（排程/合批/仲裁/去重/重试仍归调用方或 kit）；不做会话选择（那是 registry / 调用方的编排）；
  不写盘、无状态、无定时器；不 import 任何 `@earendil-works/*`（类型用结构化最小接口 `{ sendUserMessage(...) }`）。
- 测试（`node --test`，≥ 10 例）：选项规范化（空/单键/未知键/非法 deliverAs/非法 expandPromptTemplates）、
  `injectUserMessage` 单参数 vs 双参数调用形状、返回值透传（undefined/thenable）、缺 sendUserMessage 抛 TypeError、
  `tryInjectUserMessage` 同步抛错被捕获且不吞 thenable、`injectCommand` 强制 expandPromptTemplates + 非法命令名抛错、
  `isStaleContextError` 正/负样本。**阴性样本必含**：bad deliverAs 必抛（不静默默认）、空/坏 target 必抛。

## lane 表（文件互斥，串行：A→B）

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **A** | 新建 `pi-session-inject/**`；根 `package.json`、`package-lock.json`、`tsconfig.json`；`registry.tsv`；`pi-plugins-ecosystem/catalog.json`、`pi-plugins-ecosystem/test/{catalog,status}.test.mjs`（supervisor 裁定追加：`libs` 精确列表加 `pi-session-inject`）；`.pi/responsibility/registration.tsv`；`scripts/ci-matrix.json`；`docs/capabilities.md`；`tools/boundary-gates.mjs`（仅 G5 `message-inject` 段：owners 加 `pi-session-inject/src/inject.mjs`，legacy 暂不动） | 建包（`src/inject.mjs` + `.d.mts` + `test/inject.test.mjs` + README/CHANGELOG/LICENSE/tsconfig/package.json）；根 workspaces/tsconfig/lock；catalog 加条目（`requires: []`）；`registry.tsv` 加一行（`npm:pi-session-inject（未发布）`，status 含「用例 N」）；`registration.tsv --write`；`scripts/ci-matrix.json` 最小追加一行（`cmd: "validate"`）；`docs/capabilities.md` 把 `pi-session-inject` 从「本轮只定义不实现」改为「已建库」（L1）；G5 owners 填本包 | `A1` `npm test -w pi-session-inject` 全绿且导出面齐全（`node --input-type=module -e` 逐一断言 8 个导出）；`A2` `npm run typecheck` + `scripts/check-catalog.mjs` + `registration-matrix --check` + `tools/boundary-gates.mjs g5` + `bash tools/verify.sh` 全绿 |
| **B**（A 完成后派） | `pi-auto/extensions/pi-auto.ts`；`pi-agent-handoff/extensions/pi-agent-handoff.ts`；`pi-mailbox/index.ts`（及 `src/delivery.ts` 若改接 `isStaleContextError`）；`pi-reload-queue/extensions/pi-reload-queue.ts`；`pi-undo/extensions/undo.ts`；五包 `package.json`（dependencies 加 `"pi-session-inject": "0.1.0"`）与受影响测试；`pi-mailbox/bin/contract-check.mjs`（仅 C14 的派发字面量判据改读 `injectCommand(pi, "/<name>"` 形态）；`docs/capabilities.md`（message-inject 现状列）；`tools/boundary-gates.mjs`（仅 G5 `message-inject` legacy 清空） | 5 处调用点改走 `pi-session-inject`（`injectUserMessage` / `injectCommand` / `tryInjectUserMessage`），**对外行为/错误处理/审计/文案逐字保持**：pi-auto waker 的 `deliverAs` 映射不变；handoff `/handoff-new`（followUp+expandPromptTemplates）与 replacement kickoff（steer）不变；mailbox 的 `send` 回调内调 `injectUserMessage`（attachments 构造、异步 thenable/死信/`onStaleContext` 全留）；reload-queue 两处命令注入不变；undo `injectCommand` 且保留 `await` 语义（返回 thenable）。contract-check C14 同步改判据；G5 legacy 清空、owners 仅本包；五包测试全绿 | `B1` 五包 `npm test -w <pkg>` 全绿；`B2` `node pi-mailbox/bin/contract-check.mjs` 全绿；`B3` 结构断言：五个文件不再出现 `sendUserMessage(`、五包 dependencies 有 `pi-session-inject`、`node tools/boundary-gates.mjs g5` 绿且 `message-inject` legacy=0 |
| **S** | `gate.sh`、`legs/**`、`LANE.md`、`REPORT.md`、`expected-paths.txt`、`docs/capabilities.md`（收尾）、`README.md`/`sessions.md`（`pi-plugins refresh`） | 父会话收口：跑全门、派 reviewer 独立复核（复核下沉）、按其意见修补、本地 commit | `S1` `bash gate.sh` 退出 0；`S2` `bash tools/verify.sh` 全绿；`S3` reviewer PASS |

## 临时禁用（用户指示 2026-12-18）

旧的整仓验收门 `tools/verify.sh` 本轮**临时禁用**（免得卡在未发布新包的版本号/依赖 pin/release-face/portability 上）：
- `legs/a2-gates.sh` 只跑 typecheck + check-catalog + registration-matrix + G5；
- `legs/s1-verify.sh` 诚实 SKIP（77），不假装绿；
- 收口后/发版批次前恢复：重新接回 `bash tools/verify.sh`，并核对 release-face/prepublish-scan/portability。

## 硬约束

- 并发写面零重叠（A 只碰新包 + 根接线 + docs/gates；B 只碰 5 个消费包 + contract-check + G5 legacy/现状列）。
- 不改行为语义/默认值/文案/审计字段；不 bump 既有包版本；不 npm publish；不 commit/push（S 才 commit）。
  `pi-session-registry` 0.1.0 仍未发布（发版批次先发它，再发本轮新包与消费方，不在本轮内做）。
- 腿一律 `legs/<域><n>-<名>.sh`；`gate.sh` 只 source `~/.pi/agent/bin/gatekit.sh`，不自抄计数。
- 新包文档不得出现 `.pi/plans/` 或本机绝对路径（prepublish-scan 会 block）。
- 阴性控制：A 的测试必须证明非法 `deliverAs`/空 target 必抛；B 的 G5 必须能在「往 legacy 文件外再写一份
  `sendUserMessage(`」时变红（沿用既有 `g5` 阴性控制腿，不回归）。

## 验收

1. `bash .pi/plans/session-inject-20261218/gate.sh` 汇总 PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/session-inject-20261218` 无 FAIL。
3. `bash tools/verify.sh` 全绿（G5 `message-inject` owner=pi-session-inject、legacy=0）。
