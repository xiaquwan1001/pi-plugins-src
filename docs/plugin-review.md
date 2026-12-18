# 自研插件定期体检（plugin-review）

> 机制入口：`node scripts/plugin-review.mjs`；每周一 10:00 由 systemd user `plugin-review.timer` 触发。
> 产物：`~/.local/state/plugin-review/latest.md`（人读）+ `latest.json`（机读）+ `<日期>.md`（留档）+ `usage-cache.json`（增量缓存）+ `last.log`。
> 只读、不修代码：它回答「哪个插件在被用/在用多少/在哪出错」「各包的自包含/耦合/职责/API 边界现在什么样」，把建议写成带数字的清单，落地由人或后续 lane 裁定。

## 1. 为什么

以前这些结论来自一次性报告（如首轮基线前的人工统计与临时 python 挖掘，不可复跑、不可对趋势）。
这里把它们固化成两条腿，并复用已有机器门（不写第二套判据）：

- **用量（A）**：会话 jsonl + 各插件账本 → 每包 7d/30d 用量、失败/拦截热点、集中度、盲区。
- **结构（B）**：`check-portability` + `package.json` + 源码 import + `registration.tsv` + `docs/ownership.md` → 自包含性 / 耦合 / 职责分工 / API 边界。

## 2. 用量数据源与口径

| 信号 | 来源 | 口径 |
|---|---|---|
| `tools` | `~/.pi/agent/sessions/**/*.jsonl` | assistant `type=toolCall` 的 `name` 命中 `.pi/responsibility/registration.tsv` 的 tool（+ wechat MCP 三工具） |
| `cli` | 同上，`bash` toolCall 的 `command` | **命令位置**命中该包 bin 名（允许 sudo/timeout/env 前缀；grep/echo 里的提及已不算；仍是估计口径） |
| `tags` | 会话 `role=user` / `custom_message` | `【pi:<source>(:<kind>)?】`，来源→包由源码 `notifyTag(...)`/字面量自动反查 |
| `blocks` | toolResult 正文**以** write-guard 拦截文案开头 | `not_read` / `modified_since_read` / `bash_mutation:<kind>` / `truncated_write`（旧/新文案都归） |
| `warns` | toolResult 里独立的 text block **以** `[write-guard warn: <code>]` 开头（只认 write/edit/bash 面） | warn / warn_after_block 档产生的模型可见警告，按与 blocks 相同的码表归桶（`bash_mutation:<kind>` 等）；与 blocks 分开计数，互不误算 |
| `ledger` | `~/.pi/agent/state/auto/audit.log*`、`agent-handoff/audit.log`、`session-spawn/audit.log`、`reload-queue/audit.log`、`~/.pi/agent/mailbox/logs/*`、`~/.pi/wechat/gateway.log`、`state/taskboard/board.db`（events + tasks.created_at）、`session-integrity` 存量快照 | 窗口内事件数；缺文件=该包无此账本 |

扫描范围：`~/.pi/agent/sessions` 下全部 `.jsonl`（排除 `subagent-artifacts/` 重复导出与 `.jsonl.gz` 历史压缩件，只扫 mtime 在窗口内改过的文件）。
增量缓存按文件 `size+mtimeMs` 复用，命中时整轮 <5s，首次全扫约 25s / 2.3 GB。

**诚实盲区**（no-signal ≠ 未使用）：斜杠命令（`/undo` `/context` 等）与快捷键不进会话 jsonl；
`pi-file-write-guard` / `pi-session-integrity` 默认无事件日志（前者从 toolResult 反推，后者只有状态快照）；
只有命令面且无账本的包在报告里标 **P3 不可测盲区**，不给「候选退役」结论。

## 3. 结构评估四个维度（判据来源）

| 维度 | 判据 | 来源 |
|---|---|---|
| **自包含性** | `check-portability --json`（tarball 清单 P1 / 裸 import 声明 P2 / 相对 import 不逃包根 P3 / pack 幂等 P4 / bin 启动 P5 / 平台 caveat P6）；README 主题覆盖（安装/用法/环境变量/限制/排障）+ CHANGELOG/LICENSE 存在；`package.json files` 是否含 README/CHANGELOG/LICENSE；未声明裸 import（宿主提供包 `HOST_PROVIDED` 豁免，与 check-portability 同表） | `scripts/check-portability.mjs` + 本脚本 |
| **耦合** | workspace 依赖声明 ↔ 实际 import 双向差（声明未用 / 用了未声明 / 未用 caret 范围 `^x.y.z`）；入向消费者数；重复实现候选（kit 叶子函数 + 已登记双实现之外的 `function writeJsonAtomic|expandHome|rotateLog|pidAlive|procStart|resolveHubEndpoint|mailboxRoot|resolveHubTarget` 定义；薄包装委托 kit 与 `.d.mts` 不算）；`globalThis[Symbol.for(...)]` 符号涉及包数 | 源码静态扫描 + `docs/ownership.md` §4/§5 登记口径 |
| **职责分工** | `registration.tsv` 注册面计数（tool/command/event/provider/cli/skill）；`docs/ownership.md` §2 状态根 writer 数；§1 事件共管：已登记全部 handler 包的不报，只报**未登记共管**；§3 注册名覆盖（含前缀+后缀别名简写） | `.pi/responsibility/registration.tsv` + `docs/ownership.md` |
| **API 边界** | `exports` 子路径 ↔ 全仓消费者（包间 import + scripts/tools/tests 引用）；零消费子路径候选（排除 `.`/`.json`/ownership §4 已登记外部面）；`export *` 泄漏；`*_API_VERSION` 常量；provider 符号；exports 子路径是否在 ownership §4 登记 | `package.json exports` + 源码扫描 + `docs/ownership.md` §4 |

## 4. 建议生成（启发式，逐条附数字）

- 用量侧：拦截热点（30d blocks ≥10，比例 >25% 升 P1）、零信号（无任何可达面且无账本 → P3 盲区；有工具/CLI 可达面但 30d 0 → P2 候选退役）、近 7 天静默、使用集中（单项目 ≥80%）、遥测缺口（有工具调用但无账本可统计）、热点工具（多工具包中单一工具 ≥90%）。
- 结构侧：portability problem（P1）、缺 README/README 主题缺（P2）、files 漏件（P2）、未声明裸 import / 相对 import 逃逸 / 未声明 workspace import / 未登记重复实现（P1）、workspace 依赖未用 caret 范围 / 声明未用（P2）、注册名未进 ownership §3 / 未登记事件共管（P2）、零消费出口 / `export *` / 未登记 exports 子路径（P2）。
- 严重度只是分流建议，不代表已经裁定；报告本身是输入，落地仍走「改代码 + `tools/verify.sh` + 复核」。

## 5. 命令与验收

```bash
node scripts/plugin-review.mjs                 # 全量（默认 30d 窗口；写报告与缓存）
node scripts/plugin-review.mjs --mode structure # 只做结构评估（约 12s；含 check-portability）
node scripts/plugin-review.mjs --mode usage --days 7
node scripts/plugin-review.mjs --json --no-write
node scripts/plugin-review.mjs --selftest      # 阴性控制：会话抽取 6 例 + 结构夹具 6 例
```

- `--selftest` 证明判据非空：工具/CLI/拦截/标签各有阳性样本；无标记消息零事件；结构夹具上未声明 import、零消费出口、未登记重复实现、`export *`、README 主题缺失各自命中，干净包不误报；失败注入（portability 脚本必败）只产出一条 `(repo)` 全局 finding、每包 `selfContained.portability=null`，不逐包刷失败。
- 环境变量 `PI_PLUGIN_REVIEW_PORTABILITY_SCRIPT`：覆盖结构侧调用的 portability 脚本路径（缺省为仓内 `scripts/check-portability.mjs`；`analyzeStructure` 的 `portabilityScript` 参数优先）。脚本执行失败/超时（600s）时 `structure.portability = { error, results: [] }`，报告表逐包显示 `portability n/a`，仅一条全局 P2 finding 并跳过该维度。
- 定期单元：`plugin-review.timer`（Mon 10:00，Persistent=true，RandomizedDelaySec=900）→ `plugin-review.service`；`automation --check` 可看到该单元且无死指针。
- 机制不自带 gate（它给建议不阻断）；结构侧已有硬门仍归 `tools/verify.sh`（G1/G2/G4 + contract + portability + registration-matrix 等）。
