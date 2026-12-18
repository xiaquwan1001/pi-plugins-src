# L3 跨插件公共接口面与隐式耦合 —— 只读取证审计

- 审计对象：`/home/xuqianhui/pi-plugins`（12 个 workspace 包）
- 纪律：全程只读，未改任何产品文件；未跑根 `npm test`；未 `npm install`；未 git 写操作。
- 基线证据（可复跑）：`timeout -k 60 300 node pi-mailbox/bin/contract-check.mjs` → `SUMMARY pass=20 fail=0`（20 行 PASS / 0 FAIL）。下文所有「门没查」结论都建立在「门自己全绿」这一事实上。

## Review

### Correct（已确认无问题的部分）

1. **契约门真实可跑、不假 SKIP**：`pi-mailbox/bin/contract-check.mjs:36-64` 用「向上找同时含 `registry.tsv` 与 `pi-agent-handoff/` 的目录」定位根，单仓 checkout 才 77 SKIP；实测在检出内 20 项全跑（`SUMMARY pass=20 fail=0`）。C1/C6/C11/C13/C15/C16/C19 都是**行为断言**（import 模块 + 临时目录 + 假根），不是纯 grep。
2. **两个内部包确实接线了，不是新建未用**：
   - `pi-plugin-kit` 消费方 6 处：`pi-auto/src/kit/paths.ts:11-20`、`pi-agent-handoff/src/{config,last-handoff}.ts`、`pi-file-write-guard/src/config.ts:9`、`pi-session-integrity/src/{paths,proc}.mjs`、`pi-wechat-gateway/src/state-file.ts:14`。
   - `mcp-stdio-server` 消费方 2 处：`pi-wechat-gateway/src/mcp.ts:196,206`（`createRequestHandler`/`serveStdio`）、`web-search/mcp-server.mjs:22`（`serveStdio`）。
3. **原子写/`/proc` 解析已收敛单点**：`grep -rn "function atomicWrite|function pidAlive|lastIndexOf(\")\")"` 只剩 `pi-plugin-kit/index.mjs` 与白名单 `pi-mailbox/src/contract.mjs`（后者是发布面，注册表已写明理由）。`writeFileSync`+`renameSync` 同文件成对形状只在这两处 + `.pi/plans/` 原型。
4. **pi-auto 不再是信箱写方**（注册表/C7 的承诺成立）：`grep -rn "mailbox|presence" pi-auto/src pi-auto/extensions` 只命中注释与 README 文案，零代码写入；`pi-auto/extensions/pi-auto.ts:58-64` 改为 `pi.getCommands()` 探测 `/handoff-new`，不再扫 `settings.json` 文本——这是比 1.x 更好的接缝。
5. **exports / files / bin 无悬空**：逐个包把 `exports`、`pi.extensions`、`pi.skills`、`bin`、`files` 全路径存在性机检（脚本见附录 A），12 包全 `ok`，零「指向不存在文件」。

### Finding

#### 接口清单（问 1）

**向宿主暴露的面（全量，file:line）**

| 包 | 工具 | 命令 | 快捷键 | 事件钩子 |
|---|---|---|---|---|
| context-meter (`pi-context-readout`) | `context_usage`（`extensions/pi-context-readout.ts:143`） | `/context`（`:164`） | — | `agent_end`(`:174`)、`session_start`(`:178`) |
| pi-agent-handoff | `session_handoff`（`extensions/pi-agent-handoff.ts:207`） | `/handoff-new`(`:275`) | — | `agent_settled`(`:383`)、`before_agent_start`(`:390`)、`session_start`(`:394`) |
| pi-auto (`pi-auto-unattended`) | `auto_switch`(`src/units/session/switch.ts:58`)、`auto_timer`(`src/units/timer/index.ts:134`)、`auto_bg`(`src/units/bg/index.ts:98`) | `/auto`(`switch.ts:168`)、`/timer`(`timer/index.ts:253`) | — | `agent_before_settle`、`agent_settled`、`agent_end`、`turn_end`、`tool_execution_start`、`session_start`、`session_shutdown`（`extensions/pi-auto.ts:72-121`） |
| pi-mailbox | — | `/mailbox`(`index.ts:239`) | — | `session_start`(`:174`)、`session_info_changed`(`:231`)、`session_shutdown`(`:236`) |
| pi-reload-queue | `reload_runtime`(`extensions/pi-reload-queue.ts:99`) | `/reload-later`、`/rl`(`:80,84`) | `ctrl+shift+r`(`:150`, `src/queue.ts:30`) | `agent_settled`(`:132`)、`session_start`/`session_shutdown`(`:169,170`) |
| pi-session-integrity | — | 12 个注册名 = 6 命令 × 2 别名（`src/commands.mjs:182,206`：`session-integrity`/`-check`/`-fork`/`-conflicts`/`-legacy`/`-audit` + `session-guard*`） | — | `session_start`、`agent_start`、`agent_settled`、`session_compact`、`session_before_switch`、`session_shutdown`（`src/guard.mjs:330-416`） |
| pi-undo-stack | — | `/undo`(`extensions/undo.ts:127`) | `alt+u`(`:20,138`) | `before_agent_start`、`session_start`、`session_shutdown`(`:151-165`) |
| pi-web-search-local | `web_search`、`web_fetch`、`web_providers`(`index.ts:74,97,114`) | `/websearch`(`:130`) | — | `session_start`(`:223`) |
| pi-file-write-guard | — | — | — | `session_start`、`session_tree`、`session_compact`、`tool_call`、`tool_result`(`extensions/write-guard.ts:195-312`) |
| pi-wechat-gateway（非插件） | MCP `wechat_send`/`wechat_status`/`wechat_pull`(`src/mcp.ts:64,80,85`) | CLI `bin/pi-wechat-gateway.mjs` | — | — |
| MCP（web-search） | 同上 3 工具（`mcp.json` 的 `web-search`） | `bin/websearch.mjs`、`mcp-server.mjs` | — | — |
| pi-plugin-kit / mcp-stdio-server | 不面向宿主（库） | — | — | — |

- **名字冲突：无**。工具名/命令名集合两两不相交（`grep` 上表并比对）；`/reload` 被内置占用是**已知并规避**的（`pi-reload-queue/extensions/pi-reload-queue.ts` 只注册 `/reload-later`+`/rl`，README:88 有解释）。
- **语义重叠（设计上的双入口，非冲突）**：`context_usage` ↔ `/context`；`auto_switch` ↔ `/auto`；`reload_runtime` ↔ `/reload-later`。三对都是「LLM 工具 + 人用命令」同实现，可接受。
- **真·重叠需注意**：`pi-undo-stack` 的 `/undo`(`alt+u`) 与宿主 `/tree` 是同一套 `navigateTree`（`pi-undo/extensions/undo.ts` 头注释），语义边界靠文档而非代码约束。
- **公开承诺 vs 内部细节**：
  - 真承诺（有 exports 或文档背书）：`pi-mailbox/contract`（`contract.md` 写明「真源」）、`pi-session-integrity/core`（`core.mjs:25-28` 冻结面 + `CORE_API_VERSION=3`）、`pi-auto/contract`、`pi-reload-queue/queue`、`web-search/tools`。
  - **内部细节被当承诺暴露**：`pi-auto/src/contract.ts:6-18` 把 `units/session/idle.ts`（22 个导出，含 `IdleHost`/`armIdle`/`fireIdle`/`scheduleNudge`）、`units/timer/store.ts`、`units/bg/store.ts`、`units/night.ts` 整体 `export *` 出去，且 `files` 含 `src` ⇒ 这些单元内部实现被**发布为 npm 公共面**，唯一消费者是本仓 `pi-auto/test/*.mjs`（`grep -rn "src/contract.ts" pi-auto/test` 4 处）。重构单元会「破坏公共 API」，但没有任何外部用户。

#### 契约门覆盖审计（问 2）

C1..C19 逐条对应的真实约束（行号见 `contract-check.mjs`）：C1 信箱根 4 出口同式(`:170`) / C2 contract.md 与读方版本(`:223`) / C3 读方无多处硬编码根(`:251`) / C4 `CORE_API_VERSION` 冻结面(`:286`) / C5 `autoRoot()`(`:301`) / C6 state·timers·bg 同根(`:336`) / C7 pi-auto 非信箱写方(`:372`) / C8 pi-auto 分层(`:403`) / C9 wechat 精确版本(`:441`) / C10 vendor 探针(`:448`) / C11 handoff 无补丁+只读探测(`:456`) / C12 handoff validate 三步(`:529`) / C13 write-guard truncation(`:539`) / C14 命令名同源(`:570`) / C15 brief 32 KiB 同源(`:583`) / C16 auto 状态回灌(`:648`) / C17 无 tmux/守护(`:778`) / C18 MCP 协议版本(`:812`) / C19 systemd 模板(`:860`)。

**没被任何门检查的真实约束（5 例）**

- **P1 — presence 必填字段集合（`busy`/`boot`）无门**。`contract.md:49-50` 把 `busy`、`boot` 标为 ✅ 必填；代码 `pi-mailbox/src/presence.mjs:20` 只 `PRESENCE_REQUIRED = ["pid","cwd","heartbeatAt"]`，`contract.mjs:167` 的自检按这 3 个判。C2 只验「文档里有 `presence/` 字样」(`:238`)。写方漏写 `boot` ⇒ `bin/mailbox-send:198` 的 `--include-boot` 判据失效 ⇒ 与 `nudge.sh` 重复投递，零告警。
- **P1 — 信箱投递语义（`contract.md` §2 读方语义 1-8）无门**。合并/去重/`expiresAt`/`.bad`/`.stale` 扣件/附件白名单与 32 MB 上限（`contract.md:92-135`、`src/attachments.ts:22`）全无机检；C2 只做 3 个字符串包含。把 `planDelivery` 的保守口径（`src/delivery.ts:133-139`）改成「按最新一条」时门仍绿（本包有 `test/`，但门不跑测试）。
- **P1 — `pi-auto` 状态字段契约无门**。`src/kit/state.ts:12-43` 的 `AutoState` 有 20 个字段，C16(`:648-777`) 只断言 `keepAlive/renewCount/renewDone/handoffStage/handoffPercent/rounds/phase` 7 项；`timer`/`bg` 索引 schema（`units/timer/store.ts:15`、`units/bg/store.ts:11`）完全无门。
- **P2 — handoff ↔ auto 的手递接缝只查「命令名」。** C14(`:570-581`) 用正则抓 `sendUserMessage(\`/xxx ` 与 `registerCommand("xxx")` 比对名字。`pi-auto` 派发的 **brief 正文契约**（`policy/handoff-brief.ts` 产出的 `mechanicalBrief` 必须 ≥ handoff 的 `minBriefChars=40`，`pi-agent-handoff/src/config.ts:18`）无门；且 `/handoff-new` 命令通道**根本不校验** `minBriefChars`（只在工具 `execute` 里校验），这条接缝上「短 brief 被静默接受」是不可见的。
- **P2 — `core.mjs` 导出名清单（57 个）无门。** C4 只 grep `export const CORE_API_VERSION` 与 README 是否提到这个名字(`:286-299`)。CHANGELOG 承诺「57 个导出名逐条不变」，删掉 `sessionKey`（`~/pi-hub-suite` 在用）门仍绿。
- **P2 — 版本三者一致（package.json / registry.tsv / CHANGELOG）无门。** 见问 5，已真实漂移。
- **P2 — `mcp-stdio-server` 错误码表与 pi-mcp 对拍无门。** `mcp-stdio-server/index.mjs:22-23` 自己写着「两边对拍靠 C18 与**这里的人工一致**」，但 C18(`:812-858`) 只比 `SUPPORTED_PROTOCOL_VERSIONS`，不比 `JSON_RPC_ERROR_CODES`。

**门自身的假绿风险（判据太浅）**

- **C2**(`:223-249`) 纯文案包含：`contract.md` 只要还含 `presence/`、`inbox/`、`logs/`、`mailboxRoot` 与一个整数 `contractVersion` 就 PASS——文档与实际字段表可以完全不符（就是上面 presence 必填项那件事）。
- **C4**(`:286-299`) 纯常量名 grep，不验导出集（同上）。
- **C3**(`:251-284`) 只在 `path.join(os.homedir(), ".pi", "agent", "mailbox")` 这一种**字面写法**上计数；写成 `path.join(os.homedir(), ".pi/agent/mailbox")` 或先 `const base = path.join(os.homedir(), ".pi")` 再拼，即可绕过。
- **C10**(`:448`) 只 grep 两个符号名（`getUpdates`/`sendMessageWeixin`）出现在文件里，不看它是否仍被启动路径调用。
- **C12**(`:529`) 只对 `scripts.validate` 字符串跑 3 个正则。
- **C16** 判据写得很细（连审计 kind 都锁），是门里质量最高的一条，可作为其余条目的模板；反过来说明其余条目普遍停留在「文案/形状」层面。
- 结构性风险：`pi-mailbox/src/contract.d.mts` 是**手写**类型面，根 `tsconfig.json` `checkJs` 未开（注释明说 `checkJs 关着`）⇒ `.d.mts` 与 `.mjs` 实现漂移不会被 `tsc` 抓到，也没有门对拍这两者。

#### 隐式耦合清单（问 3）

**(a) 状态目录布局（`<agentDir>` 下的兄弟根，跨包无契约）**

- `<agentDir>/state/auto/`（`pi-auto/src/kit/paths.ts:42-44`，`session-<pid>.json`、`timers/`、`bg/`、`audit.log`、`boot-consumed/`）
- `<agentDir>/state/agent-handoff/`（`pi-agent-handoff/extensions/pi-agent-handoff.ts:68`，`last-handoff.json`、`audit.log`、`pi-subagents-bridge.log`）
- `<agentDir>/session-integrity/{claims,owners,conflicts,repairs}/`（`pi-session-integrity/src/paths.mjs:59-73`）
- `<agentDir>/mailbox/{presence,inbox,logs}/`（`pi-mailbox/src/paths.mjs:36-70`，**不跟** `PI_CODING_AGENT_DIR`）
- `<agentDir>/extensions/subagent/config.json`（pi-subagents 的，被 handoff 只读探测：`pi-agent-handoff/extensions/pi-subagents-support.ts:52,63-65`）
- 耦合点：**pi-auto 的告警文案硬编码了 handoff 的路径** `~/.pi/agent/state/agent-handoff/audit.log`（`pi-auto/src/units/session/settle.ts:70,81`）。handoff 改状态目录 ⇒ 这句提示当场说谎，且没有任何门/测试覆盖。

**(b) 环境变量面（跨包共享，无单一清单）**

`PI_CODING_AGENT_DIR`(16)、`PI_MAILBOX_DIR`(17)、`PI_AUTO_MAILBOX_DIR`(8)、`PI_WECHAT_MAILBOX`(8)、`PI_AUTO_AGENT_STATE`(8)、`PI_HUB_BOOT`/`PI_HUB_UPLOAD_DIR`（pi-auto ↔ pi-hub-suite ↔ pi-mailbox 附件白名单）、`PI_SUBAGENT_*`/`PI_FABRIC_*`（三份 `inChildProcess` 实现，见 (e)）。

**(c) presence 与 session-integrity owners 的关系**

- 两者**互不引用**（`grep -rn "session-integrity" pi-mailbox pi-wechat-gateway` 零命中；`grep -rn "presence\|mailbox" pi-session-integrity/src` 零命中）：presence=`<pid>.json` 在线名册（谁在线/忙/是否 boot），owner=`<sha256(sessionFile)[:32]>.owner.json` 写者指针（谁在写这份会话文件），键空间与用途都不同。CHANGELOG 已明确写「两者不互相替代」（`pi-session-integrity/CHANGELOG.md` Unreleased 文档段），**结论正确，但无门守卫**：任一方把 `sessionKey` 改成也用于 presence，或让 pi-mailbox 读 owners，都不会变红。
- 唯一的现实耦合是**消费侧**：`pi-hub`（外部）同时读两者（`core.mjs` 导出面 + `owner <session> --json`），仓内无法验证。

**(d) pi-auto 对 mailbox 目录的直接读写：已清零（2.0），量化证据**

`grep -rn "mailbox|presence|PI_MAILBOX" pi-auto/src pi-auto/extensions` → 8 条命中全为注释/文案（`src/kit/wake.ts:4-8`、`units/bg/store.ts:61`、`units/boot/index.ts:10`、`units/timer/index.ts:139,211,287`）。仍存在的**语义复制**：`pi-auto/src/kit/wake.ts:60-75` 的 `mergeWakes`（50 ms 窗口合并 + `dedupeKey` 只留最新 + 「任一条 followUp ⇒ 整批 followUp」）与 `pi-mailbox/src/delivery.ts:95-139` 的 `planDelivery`（同批合并 + `dedupeKey` 去重 + 同一条保守口径）是**同一套批处理规则的两份实现**，仅注释互指（`wake.ts:54`「与 1.0 的 pi-mailbox 合并口径同名」）。这是「谁复制了谁」的最典型一对：**pi-auto 复制了 pi-mailbox**，且没有任何门/测试断言两者一致。

**(e) 重复实现的文件对（逐对给出）**

| 能力 | 副本 A | 副本 B | 是否有门 |
|---|---|---|---|
| `mailboxRoot`/`expandHomeTilde` | `pi-mailbox/src/paths.mjs:21-43` | `pi-wechat-gateway/src/config.ts:40-58` | **有**（C1，8 例行为，含 `~`/空值/优先级） |
| `agentDir` | `pi-plugin-kit/index.mjs:21-26` | `pi-agent-handoff/extensions/pi-subagents-support.ts:57-61`（`agentDirFromEnv`，**未用 kit**，且值 `"~"` 时才展开，与 kit 语义不同） | **无** |
| `inChildProcess` | `pi-auto/src/kit/paths.ts:63-73`（6 个 env） | `pi-agent-handoff/src/config.ts:61-69`（4 个 env，**漏 `PI_SUBAGENT_PARENT_SESSION`/`PI_ASYNC_NATIVE_RUNNER`**） | **无** |
| 批合并/去重/`deliverAs` 保守口径 | `pi-mailbox/src/delivery.ts:95-139` | `pi-auto/src/kit/wake.ts:60-75` | **无** |
| 原子 JSON 写 | `pi-plugin-kit/index.mjs:56-72`（**不 fsync 目录**） | `pi-mailbox/src/contract.mjs:45-61`（`fsyncDir()`，抗掉电） | 白名单仅「不重复」口径，**无行为对拍** |
| `rotateLog` | `pi-plugin-kit/index.mjs:85-93`（默认 2 MiB） | `pi-mailbox/src/log.mjs:37`（`LOG_MAX_BYTES` 2 MiB） | 值相同但**无门** |
| `pidAlive` | `pi-plugin-kit/index.mjs:162-177`（`/proc` starttime 校验） | `pi-mailbox/src/presence.mjs:42-49`（只 `kill(pid,0)`，`EPERM`=活；**不校验 starttime**） | **无**（口径有意不同：presence 不需要防 pid 复用；但无人记录这层差异） |
| `sessionKey`/`ownerAlive` | `pi-session-integrity/src/paths.mjs:88`、`src/owner.mjs:47` | —（唯一实现；外部 `pi-hub` 已改为 import core） | 无（C4 不验导出名） |
| `localDate` | `pi-plugin-kit/index.mjs:209`（pi-auto 经 `kit/paths.ts:23` 复用） | `pi-mailbox/bin/contract-check.mjs:657` 夹具里内联同一算法 | 夹具，可接受 |

**(f) 协议副本**

`SUPPORTED_PROTOCOL_VERSIONS` 两份硬拷贝（`pi-wechat-gateway/src/mcp.ts:33`、`web-search/mcp-server.mjs:31`），由 C18 与已装 pi-mcp 逐字对拍；`JSON_RPC_ERROR_CODES` 一份（`mcp-stdio-server/index.mjs:25-31`）但对 pi-mcp 无对拍（见上）。

#### pi-plugin-kit / mcp-stdio-server 消费情况（问 4）

- **都被真实消费，不是「新建未接线」**。消费方清单见「Correct 第 2 条」，8 条 import 命中（不含测试与 `.pi/plans/`）。
- 但 `pi-plugin-kit` 的**唯一性承诺有例外**：注册表写「原子 JSON 写都只在这里出现，唯一白名单是 `pi-mailbox/src/contract.mjs`」——成立；然而 `pi-agent-handoff` 的 `agentDirFromEnv` 与 `pi-auto` 的 `inChildProcess` 复制了 kit **已有的**能力（`agentDir` 有 kit 实现；`inChildProcess` 不在 kit 里，属遗漏而非违反）。gate lane 的自查口径只覆盖「writeFileSync+renameSync 成对形状」，不覆盖这两处。

#### 版本/文档漂移（问 5）

复跑命令（附录 B）。实测不一致：

| 包 | package.json | registry.tsv（install / status） | README | CHANGELOG 最新段 | 判定 |
|---|---|---|---|---|---|
| `pi-mailbox` | **0.7.0** | `npm:pi-mailbox@0.6.2` / `活跃 0.6.2`（`registry.tsv:57`） | `0.6.2`（`README.md:80`） | `## 0.7.0 — 2026-12-08` | **漂移**：0.7.0 已发（CHANGELOG+package.json），registry/README 未 refresh（README 由 registry 生成） |
| `pi-session-integrity` | **0.5.0** | `npm:pi-session-integrity@0.5.0` / **`活跃 0.6.0`**（`registry.tsv:58`） | **`活跃 0.6.0`**（`README.md:72`） | 只有 `## Unreleased` + `## 0.5.0 — 2026-12-07`；`grep -rn "0\.6\.0" pi-session-integrity/` → **0 命中** | **漂移（更坏）**：0.6.0 不存在于包内任何地方，是 registry 凭空写出的状态版本 |
| 其余 10 包 | 0.1.0 / 0.1.4 / 0.3.0 / 0.3.2 / 0.3.4 / 0.6.0 / 2.0.0 / 0.1.0 / 0.1.0 | 与 package.json 一致 | 一致 | — | ok |

- `pi-reload-queue` 注册表写「0.1.0（未发布 npm）」，package.json 亦 0.1.0，一致；但它的 `files` 与 workspace 成员资格是「可发布」形状，只是没发——属有意（README:88 有说明），非漂移。
- 根 CI（`.github/workflows/ci.yml`）跑 `contract-check` + 两个 lane 门，**没有任何一步校验版本三者一致** ⇒ 这类漂移会永久沉默。

#### 死导出 / 死代码（问 6）

- `files`/`exports`/`bin` 指向不存在文件：**0 处**（附录 A 脚本全 `ok`）。
- **死导出（本仓零消费者，且非文档承诺）**：
  - `pi-plugin-kit` 的 `DEFAULT_LOG_MAX_BYTES`（`index.mjs:75`）：`grep` 除了定义处与其默认参数以外 **0 引用**。可去（或至少不导出）。
  - `pi-mailbox/index.ts:49-76` 的「兼容旧名」re-export 块（`writeMessage`/`atomicWriteJson`/`rotateLog`/`selfCheckMailbox`/`collectPresenceGarbage`/`DEAD_PRESENCE_AGE_MS`/`PRESENCE_GC_INTERVAL_MS`/`planDelivery`/`isExpired`/`resolveDeliverAs`…）：本仓**零 import**（`grep` 只在 `index.ts` 与 `.pi/plans/` 自测里出现），外部消费者不可验证。注册表自己说「历史复用方已退役（2026-12-07）」⇒ 这批是**无消费者的兼容面**。
  - `pi-auto/src/contract.ts` 里 `units/*` 的整段 `export *`（见问 1 末条）：唯一消费者是本仓测试。
  - `pi-session-integrity/core.mjs` 的 `legacyHistory*`/`purgeLegacyHistory`/`claims*` 系列：本仓只有 CLI/guard 用，属「外部面冻结」而非死代码——不计入。
- **代码注释里的陈旧路径（非代码缺陷，但会误导维护者）**：`pi-mailbox/src/delivery.ts:134` 指向 `pi-auto/src/session/handoff.ts:128`，该文件在 pi-auto 2.0 已不存在（现为 `src/units/session/settle.ts`）。

#### 可化简建议（问 7，按 收益/风险 排序）

1. **`pi-auto/src/contract.ts:6-18` 收窄到真接缝**（收益高/风险低）。把 `units/session/idle.ts`、`units/timer/store.ts`、`units/bg/store.ts`、`units/night.ts` 的 `export *` 换成显式名单（当前测试实际用到的 `statePath`/`timersPath`/`bgIndexPath`/`assembleBootBrief`/`parseBootPointers`/`headLines`/`bootConsumedRoot` 等）。理由：这些是已发布 npm 包（`npm:pi-auto-unattended@2.0.0`）的公共面，`export *` 让任何单元重构都变成 semver 破坏。
2. **批处理规则单点化**（收益高/风险中）。把「同批合并 + `dedupeKey` 只留最新 + 任一条 followUp ⇒ 整批 followUp」抽成 `pi-plugin-kit` 的纯函数（~40 行，零宿主依赖），让 `pi-mailbox/src/delivery.ts:95-139` 与 `pi-auto/src/kit/wake.ts:60-75` 都调它；再加一条 gate（如 C20）断言两侧对同一夹具输出同一 `{text, deliverAs}`。这是当前唯一「两份活实现 + 零对拍」的语义副本。
3. **补 3 条低成本 gate，专治现有假绿**（收益高/风险低）。① C2 加「`contract.md` 字段表解析后 `presence` 必填集合 == `PRESENCE_REQUIRED`」（直接把 `presence.mjs:20` 与文档锁死，顺手修 `busy`/`boot` 的不一致）；② 新 C20「`core.mjs` 导出名集合快照比对」（把 57 个名字写成常量表，删名即红）；③ 新 C21「`package.json.version` ↔ `registry.tsv` install/status ↔ CHANGELOG 最新 `## x.y.z`」三方一致（一次性消灭问 5 的两处漂移并防复发）。
4. **`inChildProcess` 与 `agentDir` 收进 kit**（收益中/风险低）。`pi-auto/src/kit/paths.ts:63-73` 与 `pi-agent-handoff/src/config.ts:61-69` 合并成 kit 的一个函数（取两者 env 并集：`PI_SUBAGENT_CHILD|DEPTH|PARENT_SESSION|RUN_ID|INDEX`、`PI_ASYNC_NATIVE_RUNNER`、`PI_FABRIC_DEPTH|AGENT_NAME`）；handoff 的 `agentDirFromEnv`(`pi-subagents-support.ts:57-61`) 直接换 kit 的 `agentDir`。当前差异是**实际行为差异**（handoff 少认两个 env ⇒ 在 async runner 里仍会注册扩展）。
5. **删 `pi-mailbox/index.ts` 的兼容 re-export 块**（收益中/风险中）。先跑一次 `grep -rn "pi-mailbox<from"` 覆盖 `~/.pi/boot-agents`、`~/.local/bin`、`pi-hub-suite` 三个外部面再删；保留 `contract.md` 承诺的最小集合（`selfCheckMailbox`/`writeMessage`/`mailboxRoot`/`readPresence`）即可。附带把 `pi-plugin-kit` 的 `DEFAULT_LOG_MAX_BYTES` 取消导出。

### Merge verdict

**OK with notes** —— 无 P0。接口面无名字冲突、两个内部包已接线、原子写/`/proc` 已单点、门自身 20/20 绿且多数条目是行为断言。需要在下一轮修的是 **P1 三组「契约有文字、门零覆盖」**（presence 必填字段 `busy`/`boot`、信箱投递语义、pi-auto 状态 schema）与 **P1 版本漂移**（`pi-mailbox` 0.7.0 / `pi-session-integrity` 注册表虚构 0.6.0）。

---

## 附录 A —— exports/files/bin 存在性机检（可复跑，只读）

```bash
cd /home/xuqianhui/pi-plugins && node -e '
const fs=require("fs"),p=require("path");
const dirs=["pi-agent-handoff","context-meter","pi-file-write-guard","pi-session-integrity","pi-mailbox","pi-auto","pi-undo","web-search","pi-wechat-gateway","pi-reload-queue","pi-plugin-kit","mcp-stdio-server"];
for(const d of dirs){
 const pkg=JSON.parse(fs.readFileSync(p.join(d,"package.json")));
 const miss=[];const chk=(k,v)=>{if(typeof v==="string"&&v.startsWith("./")&&!fs.existsSync(p.join(d,v)))miss.push(k+" -> "+v)};
 for(const [k,v] of Object.entries(pkg.exports||{})){typeof v==="string"?chk("exports"+k,v):Object.entries(v).forEach(([kk,vv])=>chk("exports"+k+"."+kk,vv))}
 for(const e of (pkg.pi?.extensions||[]))chk("pi.extensions",e);
 for(const e of (pkg.pi?.skills||[]))if(!fs.existsSync(p.join(d,e)))miss.push("pi.skills -> "+e);
 for(const [k,v] of Object.entries(pkg.bin||{}))chk("bin."+k,v);
 const filesBad=(pkg.files||[]).filter(f=>!fs.existsSync(p.join(d,f)));
 console.log(d.padEnd(24), miss.length?"MISSING: "+miss.join(","):"exports/bin ok", filesBad.length?"files MISSING: "+filesBad:"files ok");
}'
```
输出：12 行全 `exports/bin ok  files ok`。

## 附录 B —— 版本三方对拍（可复跑，只读）

```bash
cd /home/xuqianhui/pi-plugins
for d in pi-agent-handoff context-meter pi-file-write-guard pi-session-integrity pi-mailbox pi-auto pi-undo web-search pi-wechat-gateway pi-reload-queue pi-plugin-kit mcp-stdio-server; do
  node -e "const p=require('./$d/package.json');console.log('pkg      $d'.padEnd(40),p.version)"
done
awk -F'\t' '!/^#/&&NF>=7{print "registry " $1}' registry.tsv | sed 's/$/ /'   # 配合上面第二列 install/status 阅读
grep -n "^## " pi-mailbox/CHANGELOG.md | head -2
grep -rn "0\.6\.0" pi-session-integrity/ | wc -l   # → 0
```

## 附录 C —— 门覆盖的复跑证据

```bash
cd /home/xuqianhui/pi-plugins
timeout -k 60 300 node pi-mailbox/bin/contract-check.mjs | tail -3
# → PASS C19 systemd 单元模板可渲染 ...
# → SUMMARY pass=20 fail=0

grep -n "PRESENCE_REQUIRED" pi-mailbox/src/presence.mjs pi-mailbox/src/contract.mjs
grep -n "| \`busy\`\|| \`boot\`" pi-mailbox/contract.md
grep -n "CORE_API_VERSION" pi-mailbox/bin/contract-check.mjs   # 仅常量名，不含导出名清单
grep -n "JSON_RPC_ERROR_CODES" mcp-stdio-server/index.mjs pi-mailbox/bin/contract-check.mjs | wc -l  # 门内 0 命中
```

## 未验证项

- `~/pi-hub-suite` 对 `pi-session-integrity/core` 9 个导出、`pi-mailbox/contract` 的实际 import 形状（仓外，未读）。
- 外部脚本（`~/.pi/boot-agents`、`~/.local/bin`）是否仍 import `pi-mailbox` 旧名 re-export（仓外，未读；建议 5 依赖此结论）。
- `npm pack --dry-run` 级别的 `files` 实盘核对未跑（`--dry-run` 仍会触发 `prepare`，按纪律不跑），改用路径存在性替代。
