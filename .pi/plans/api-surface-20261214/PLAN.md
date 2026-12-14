# 插件间 API 对外收敛（2026-12-14）

slug: `api-surface-20261214`
范围：**发布面（`package.json` 的 `exports`）/ 跨包版本常量 / provider 版本失配诊断**。
不做的事：① 不合并 `pi-mailbox` 与 `pi-wechat-gateway` 的「双实现 + C1/C27/C28 对拍」（刻意设计）；
② 不动 `scripts/**`、`.github/**`、`.githooks/**`、`tools/**`、根 `package.json` scripts（另一会话的地盘）；
③ 不改任何包的运行时行为，只收窄发布面、加导出常量、把失败原因说清。

## 1. 零消费者子路径出口：逐条判定

判据：全仓 `grep` + 三个外部仓（`~/pi-hub-suite` / `~/pi-hub` / `~/pi-hub-android`）零 import 命中，且本包内也
没有走包名声明的 import（只在相对路径里用源码文件）。**保留源码文件，只从 `exports` 摘掉**（收窄发布面，不删实现）。

| 子路径 | 源码 | 判定 | 理由 |
|---|---|---|---|
| `pi-agent-handoff/handoff-api` | `src/handoff-api.ts` | **摘掉** | 纯函数判据，只有 `src/provider.ts` 用相对路径 import；外部零消费。README「Programmatic API」改成「只讲 provider 符号」 |
| `pi-auto/contract` | `src/contract.ts` | **摘掉** | `export *` 把 units 内部实现发布出去（2026-12-09 审计已点名）；外部零消费 |
| `pi-session-spawn/api` | `src/spawn-api.mjs` | **摘掉** | 包内 extension/CLI 全走相对路径；跨进程消费方走 `globalThis` provider 或 CLI，不需要 import 本包 |
| `pi-reload-queue/queue` | `src/queue.ts` | **摘掉** | 零消费 |
| `pi-hub-status/status` | `src/status.ts` | **摘掉** | 零消费（本机按需 `pi -e`，只用 `/hub` 命令） |
| `pi-web-search-local/tools` | `tools.ts` | **摘掉** | 零消费；扩展与 MCP 都在包内相对 import |
| `pi-plugins-ecosystem/status` | `src/status.mjs` | **摘掉** | 零消费；CLI 走相对路径 |
| `pi-mailbox/addressing` | `src/addressing.mjs` | **保留** | 不是死代码：它是**读方唯一入口**（`docs/ownership.md` §2 的 readers 口径 + `contract-check.mjs` C28 的判据文本「读方请 import "pi-mailbox/addressing"」）；摘掉会让 C28 指向不存在的入口，并把外部读方逼回自己拼 `presence/<pid>.json`（C28 明令禁止）。写进 ownership 的对外契约段 |

真消费、继续保留的出口：`pi-mailbox/contract`（外部 14 文件）、`pi-session-integrity/core`（外部 29 文件）、
`pi-plugins-ecosystem/catalog`（`scripts/check-catalog.mjs`）、`pi-plugin-kit`（根，11 消费方）。

## 2. 版本常量统一口径

规范名 = `<面>_API_VERSION`，**导出常量**；旧名保留为 alias（一个 minor 兼容窗，不直接删）。

| 面 | 规范名（新） | 旧名（alias） | 当前值 | 落点 |
|---|---|---|---|---|
| handoff provider | `HANDOFF_API_VERSION` | —（原为内联字面量 `version: 1`） | 1 | `pi-agent-handoff/src/provider.ts`（注册处用它） |
| handoff 消费方期望值 | `HANDOFF_PROVIDER_API_VERSION` | — | 1 | `pi-auto/src/units/session/handoff-bridge.ts`（**不能 import 对方包**：没装 handoff 时 pi-auto 也要能跑；镜像常量由失配诊断兜底） |
| mailbox 契约 | `MAILBOX_API_VERSION` | `CONTRACT_VERSION` | 2 | `pi-mailbox/src/contract.mjs`（`index.ts` 两个都 re-export） |
| session-integrity 契约 | `SESSION_INTEGRITY_API_VERSION` | `CORE_API_VERSION` | 3 | `pi-session-integrity/core.mjs`（C4 门与 reload-cache 用例按旧名**字面量**读/改写 ⇒ 旧名必须保留字面量，用例兜底两者同值） |
| session-spawn provider | `SPAWN_API_VERSION` | `SPAWN_PROVIDER_VERSION` | 1 | `pi-session-spawn/src/spawn-api.mjs` |
| kit | 不设 | — | — | 叶子库没有「带版本的契约」：只有函数导出，破坏性变更由 semver 表达（本批不新增无消费方的版本号） |

`pi-session-integrity/src/core-loader.mjs` 的 `CORE_API_VERSION_EXPECTED` 是 reload 自检的镜像，保持字面量 3
（它必须能在 core.mjs 还没被 import 时先判；不是发布面）。
C21 导出名快照因新增 `SESSION_INTEGRITY_API_VERSION` 需 `--update-snapshot` 重生。

## 3. 版本失配可诊断（诊断方向修正）

现状：`version !== 1 ⇒ undefined`，调用方文案却是「pi-agent-handoff 没有加载」——**装了但版本不认**被说成**没装**。

- `pi-auto/src/units/session/handoff-bridge.ts`：新增 `resolveHandoffProvider()` 返回结构化
  `{ok:true, provider} | {ok:false, reason:"no-provider"|"version-mismatch:<got>:<want>", message}`；
  `handoffProvider()` 保留为薄封装（返回 provider|undefined）。
- `pi-session-spawn/src/spawn-api.mjs`：新增 `resolveSpawnProvider()` 同形状；
  `lookupSpawnProvider()` 保留（返回 provider|undefined，extension 的注销判据用它）。
- 文案：`pi-auto` 的 `handoffUnavailableText()` 对 `version-mismatch` 分支给「版本不认识，升级两侧其一」的明确提示；
  审计行（`handoff-skip` / `renew-refused` / `handoff-refused`）里 reason 原样带 `version-mismatch:<got>:<want>`。
- 阴性控制（必须红）：把 provider 的 `version` 改成 2 ⇒ 断言 reason 是 `version-mismatch:2:1`、文案不再说「没有加载」。

## 4. 版本与发布

按 semver：破坏性收窄出口 ⇒ 0.x 抬 minor、3.x 抬 major；纯加法（新常量/新诊断）随同批抬版。

| 包 | 旧 → 新 |
|---|---|
| pi-agent-handoff | 0.11.0 → 0.12.0 |
| pi-auto-unattended | 3.4.1 → 4.0.0 |
| pi-mailbox | 0.10.5 → 0.11.0 |
| pi-session-integrity | 0.6.1 → 0.7.0 |
| pi-session-spawn | 0.1.3 → 0.2.0 |
| pi-reload-queue | 0.1.7 → 0.2.0 |
| pi-hub-status | 0.1.1 → 0.2.0 |
| pi-web-search-local | 0.3.7 → 0.4.0 |
| pi-plugins-ecosystem | 0.1.1 → 0.2.0 |

同步：`registry.tsv`（install 段 + 用例数）、`pi-plugins-ecosystem/catalog.json`（`check-catalog --write`）、
README（`pi-plugins refresh`）、各包 CHANGELOG。发布走 `npm-pub publish`（`PATH="$HOME/bin:$HOME/.local/bin:$PATH"`），
公开镜像由 pre-push 钩子同步。

## 5. 验收（机检）

1. `bash tools/verify.sh --tests` 全绿（基线 11 PASS + 用例数对账）。
2. 改动包 `npm test -w <pkg>` 全绿；新增用例含阴性控制（坏 provider 版本必须红）。
3. `bash scripts/push-public-snapshot.sh --dry-run` 末行 `OK：快照干净`。
4. `bash .pi/plans/api-surface-20261214/gate.sh` 三态全绿（A 静态不变量 + S 分层自测）。
5. `shipcheck /home/xuqianhui/pi-plugins` 收尾（规则 32）。
