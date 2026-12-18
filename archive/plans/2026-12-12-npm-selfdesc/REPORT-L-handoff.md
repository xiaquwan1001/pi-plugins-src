# REPORT — L-handoff（pi-agent-handoff / pi-mailbox / context-meter）

> 批次 2026-12-12-npm-selfdesc；口径 `./POLICY.md`；门禁 `./gate.sh`。只改文档，未改源码、未 commit。

## 1. 改动文件

| 文件 | 改了什么 |
|---|---|
| `pi-agent-handoff/README.md` | ① 6 处裸相对路径 `state/agent-handoff/…` → `<agentDir>/state/agent-handoff/…`（原 62/83/88/163/209/213 行）；② `## Configuration` 下新增 `### 环境变量` 表（11 行，表头含「默认」）+ 一句 `<agentDir>` 默认 `~/.pi/agent`；③ 新增 `## 排障（失败看哪里）` 段（5 行「现象 → 看哪个文件/怎么 rg」）+ TOC 条目 |
| `pi-agent-handoff/CHANGELOG.md` | 0.5.1 段「（2026-12-10 早上 PiliPlus-apk 现场）」→「（2026-12-10 早上，某下游 Flutter 项目的安卓打包任务上实测）」，日期与数字保留 |
| `pi-mailbox/README.md` | ① 裸相对路径 `state/delivered-ids.json` → `<root>/state/delivered-ids.json` 并补一句 `<root>` 默认 `~/.pi/agent/mailbox`；② 新增 `## 环境变量` 表（8 行，含两个旧名、`PI_MAILBOX_INSTANCE_GUARD`、`PI_MAILBOX_EMPTY_DIR_TTL_MS`、`PI_WECHAT_INBOX_TTL_MS`）+ 一句宿主/兼容位指针 |
| `context-meter/README.md` | ① README:13「全局 `AGENTS.md` 只留一句…」→ 自含说法（「本包不自带任何提示词，也不要求你在 `AGENTS.md` 里登记」）；② 新增 `## 环境变量` 表（`PI_CONTEXT_METER_THRESHOLDS`，默认 `40,60,80`，关掉=删变量/置空）；③ 排障段里重复的 var 说明改成指向新表 |

## 2. 门禁读数

改前（本 lane 三包）：

```
FAIL pi-agent-handoff：A=PASS B=FAIL C=FAIL D=FAIL   （缺表；缺 PI_AGENT_HANDOFF_{PENDING,SAME_SESSION,WAIT}_MS、PI_HUB_BOOT、PI_HUB_CONFIG_DIR；CHANGELOG:156 PiliPlus-apk）
FAIL pi-mailbox：A=PASS B=FAIL C=PASS D=PASS         （缺表；缺 PI_MAILBOX_EMPTY_DIR_TTL_MS）
FAIL context-meter：A=PASS B=FAIL C=PASS D=PASS      （缺表）
== 合计：PASS=0 FAIL=3 SKIP=0   rc=1
```

改后：

```
$ bash .pi/plans/2026-12-12-npm-selfdesc/gate.sh pi-agent-handoff pi-mailbox context-meter
PASS pi-agent-handoff：A=PASS B=PASS C=PASS D=PASS
PASS pi-mailbox：A=PASS B=PASS C=PASS D=PASS
PASS context-meter：A=PASS B=PASS C=PASS D=PASS
== 合计：PASS=3 FAIL=0 SKIP=0   rc=0
```

## 3. env 表覆盖（「默认」列取代码真值，不抄旧文档）

- **pi-agent-handoff**（`src/` + `extensions/`）：`PI_CODING_AGENT_DIR`（`~/.pi/agent`）、`PI_AGENT_HANDOFF_CONFIG`、
  `PI_AGENT_HANDOFF_WAIT_MS`=`90000`（`src/wait.ts:DEFAULT_WAIT_MS`）、`PI_AGENT_HANDOFF_PENDING_MS`=`60000`
  （`src/provider.ts:DEFAULT_PENDING_MS`）、`PI_AGENT_HANDOFF_SAME_SESSION_MS`=`1800000`（`src/last-handoff.ts` 30 min）、
  `PI_AUTO_HANDOFF`、`PI_HUB`、`PI_HUB_BOOT`（+ 4 个历史名）、`PI_HUB_URL`、`PI_HUB_TOKEN`、`PI_HUB_CONFIG_DIR`=`~/.config/pi-hub`；
  另用一段说明宿主的 `PI_SUBAGENT_*` / `PI_FABRIC_*` / `PI_ASYNC_NATIVE_RUNNER` 子进程判据（只读不设）。
- **pi-mailbox**：`PI_MAILBOX_DIR` / 旧名 `PI_AUTO_MAILBOX_DIR` / `PI_WECHAT_MAILBOX`（优先级见 `src/paths.mjs`）、
  `PI_MAILBOX_DELIVER`=`steer`、`PI_MAILBOX_LABELS`、`PI_MAILBOX_INSTANCE_GUARD`（`0` 关）、
  `PI_MAILBOX_EMPTY_DIR_TTL_MS`=`300000`（`src/gc.ts:EMPTY_INBOX_DIR_AGE_MS`）、`PI_WECHAT_INBOX_TTL_MS`（历史写方位，本包不读）。
- **context-meter**：`PI_CONTEXT_METER_THRESHOLDS` 默认 `[40,60,80]`（`extensions/pi-context-readout.ts:THRESHOLDS`），
  非法/越界项逐条丢弃、全丢光也回默认。

## 4. 测试读数（文档改动未碰行为断言）

| 包 | 命令 | 读数 |
|---|---|---|
| pi-agent-handoff | `node --test "test/*.test.mjs"` | tests 123 / pass 119 / **fail 3** / skipped 1 |
| pi-mailbox | `node --test "test/*.test.mjs"` | tests 124 / pass 124 / fail 0 / skipped 0 |
| context-meter | `node --test "test/*.test.mjs"` | tests 15 / pass 15 / fail 0 / skipped 0 |

handoff 的 3 条 fail 全是 `test/switch-regression.test.mjs`，**改前就红**（本机全局装的 `pi-subagents` 缺依赖）：

```
$ git archive HEAD pi-agent-handoff | tar -x -C /tmp/hbase   # HEAD = 改前文档
$ cd /tmp/hbase/pi-agent-handoff && node --test "test/switch-regression.test.mjs"
tests 5 / pass 2 / fail 3
Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@earendil-works/pi-tui'
  imported from /home/xuqianhui/.pi/agent/npm/node_modules/pi-subagents/src/extension/config.js
```

另一条 fail 是 `promptTimeoutMs + timeoutAnswer=take` 的 0.90.0 选择器回归断言，同源（同文件、同外部包）。
即：与本 lane 的文档改动无关，是宿主环境的 `pi-subagents` 安装不完整。

## 5. E 类人工结论（description / README 首段 / promptGuidelines 三方）

- `pi-agent-handoff`：description「agent writes a brief → /new-equivalent swap → brief kicks off replacement」与
  README 首段、`session_handoff` 的 promptSnippet 一致；新增表里没引入任何「默认开着什么行为」的新说法
  （默认仍是 TUI 才可换手、无人值守只提示不阻断），与 guidelines 不冲突。
- `pi-mailbox`：description「deliverAs=steer by default: next window…」与 README 首段、新表 `PI_MAILBOX_DELIVER`=steer 一致；
  实例指纹默认开、`0` 关——与读侧校验默认生效一致。
- `context-meter`：description「measurement only, no injected notices」与 README 首段、新表（只有阈值一个开关、
  没有注入开关）一致；README:13 改成自含说法后不再引用本机全局 `AGENTS.md`。

## 6. 残余 / 需父会话裁决

1. **`allow-undeclared-env.txt` 未编辑**（遵守并发边界）。`pi-mailbox` 的宿主/兄弟包位已由父会话登记，本 lane 无需新增。
2. **mailbox 状态路径没写成 `<agentDir>/state/…`（与任务描述的「统一 `<agentDir>/state/…`」有偏差，按代码真值处理）**：
   `src/paths.mjs:mailboxRoot()` 的真实默认是字面量 `~/.pi/agent/mailbox`，且注释明确「默认**不跟** `PI_CODING_AGENT_DIR`」。
   写成 `<agentDir>/state/mailbox` 会让读者以为改 `PI_CODING_AGENT_DIR` 能搬信箱（假的）。故改用
   `<root>` 模板 + 真默认值，并在表尾点明「`PI_CODING_AGENT_DIR` 只影响附件根，不影响信箱根」。
   C 判据仍过（`~/…` 与 `<agentDir>` 两条模板都在文里）。
3. **handoff 新增段是中文，而该 README 正文是英文**：门禁要求表头含「默认」，POLICY 也给了中文模板；
   与该 README 里既有的中文引注风格不冲突，但若要全英文，只需替换表头首格之外的两三个词（父会话可定）。
4. **`pi-agent-handoff` 的 3 条红灯属宿主环境**（`~/.pi/agent/npm/node_modules/pi-subagents` 缺 `@earendil-works/pi-tui`），
   不在本批范围；要全绿需修那个安装（`pi install npm:pi-subagents` 或补依赖），或本机 `pi-subagents` 版本对齐。
