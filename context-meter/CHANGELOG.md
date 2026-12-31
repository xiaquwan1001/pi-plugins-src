# Changelog

## 0.11.2 — 2026-12-31

- 底栏不再遍历会话分支，按未舍入的占比判断阈值。累计统计仅在查询时读取，读取失败时 `details.turns` 为 `null`。

## 0.11.1 — 2026-12-30

- 与 Auto 共用 `pi-session-jsonl` 的已落盘调用统计；保留两行读数、展示阈值和原有字段。

## 0.11.0 — 2026-12-29（两行读数）

- `context_usage` 与 `/context` 只显示上下文、最高已达阈值和轮次，去掉行动建议；底栏仍按自定义阈值现算。
- 工具拟调用数包含已记录的嵌套调用，有嵌套才拆分。新增 `details.turns.nestedToolCalls` 和 `allToolCalls`，原 `toolCalls` 和 `totalCalls` 口径不变。

## 0.10.1 — 2026-12-29（description 与注释对齐：训练规则归 pi-auto）

- npm 包描述（`package.json` 的 `description`）更新：上下文 + 活跃分支轮次/工具调用原始计数、只测不注入消息、催办归 pi-auto。
- 扩展/读数注释由已退役的 `pi-astra-guard` 改为 `pi-auto` 模型策略；README 口径同步。行为与用例不变（19）。

## 0.10.0 — 只做测量：移除 Astra/GPT 训练会话规则

- **移除 `TURN_LIMITS` / `turnVerdict` / `turnStatus`**：100 轮上限、78 轮交接线、最低计入线（user≥2 / 有效助手≥15 / 工具≥1）以及底栏 `轮 N/100 工 M/100 用 U ⚠` 都只适用于 `gpt-6.3-astra` / `gpt-6.2-sol` 训练会话。
- `context_usage` 与 `/context` 仅保留**原始计数**：user 消息 / 助手轮（有效）/ 工具调用次数，不再输出门槛、上限、交接/保护线判读。
- 底栏只显示上下文阈值标记（`ctx ≥N% ⚠`）；不再追加轮次/上限段，也不再因轮次/工具调用带 `⚠`。
- 训练规则/提醒/交接/收口归 Auto 模型策略（`pi-auto`），本包不再负责。

## 0.9.0

- 提供子代理注册回执；区分 user 消息口径与真人发言，排除 fork 父历史。

## 0.8.0 — 2026-12-28（新增轮次/工具调用统计）

- 新增 `TURN_LIMITS` / `turnVerdict` / `turnReport` / `turnStatus`：从活跃分支统计用户轮、助手轮（有效/总）、工具调用，给出最低计入线（用户≥2、有效助手≥15、工具≥1）、78~80 交接线与 100 上限保护线判读；仍是**只测不催**（不注入消息、不新增事件钩子）。
- `context_usage` 与 `/context` 正文增加「会话轮次（活跃分支实测）」两行；底栏在原有上下文阈值标记后追加 `轮 N/100 工 M/100 用 U`（有会话内容即显示，接近/达到交接或上限带 ⚠），无会话内容时行为与旧版一致。
- 新依赖 `pi-session-jsonl >=0.1.1`，计数改用它新增的 `countSessionTurns()` 唯一实现；用例 15 → 18。
- 测试 harness 增加 `sessionManager.getBranch/getEntries` 与 `setEntries`。

## 0.7.2 — 2026-12-23（补发已合并但未进 npm 的源码/README 改动）

- 补发 0.7.1 之后已合并的本地改动（README 与 `src/readout.ts`）；无新增接口变化，用例 15 未变。

## 0.7.1 — 2026-12-19（剥离工具注册的预注入提示字段）

- `context_usage` 工具注册对象删除 `promptSnippet` / `promptGuidelines`（预注入提示字段已剥离）；`description` / `parameters` / 执行行为不变；README 中指向该字段的说法同步。

## 0.7.0 — 2026-12-16（包根具名导出收窄，破坏性）

- 包根不再导出 `THRESHOLDS/crossed/verdict/report`，只留插件 `default`；实现收进 `src/readout.ts`（随包 `files`/tsconfig 同步），
  测试改内部导入。对外契约面见 `docs/ownership.md` §4；行为与读数口径零变化。
- 用例 15（未变）。

## 0.1.8 — 2026-12-12

- 纯重发（读数口径与工具/命令无变化）：0.1.7 之后改的 README（工具自带提示面只说「要数字就调 `context_usage`」，
  不含阈值百分比；补 `PI_CONTEXT_METER_THRESHOLDS` 的 env 行）随本版进入 npm 包。

## 0.1.7 — 2026-12-09

- `files` 补 `docs` 与 `LICENSE`（README 首行引 `docs/demo.png`，此前不在 tarball 里 ⇒ npm 页面图裂）。
- README 去掉本机私有 provider pool 名与本机百分比样本：窗口大小改成「以你自己 provider 的 `contextWindow` 为准」；
  另删一处指向本仓内部计划目录的条款号引用。

## 0.1.6 — 2026-12-09

- README 安装段改成 `pi install npm:pi-context-readout`（本地检出写「指向本目录的绝对路径」），不再出现本机 monorepo 相对路径。
- **发布面（无代码变化）**：`homepage` / `bugs` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`（此前指向私有开发仓，npm 页面上的链接对读者是 404）。

## 0.1.5 — 2026-12-09

### 行为变化

- **`PI_CONTEXT_METER_THRESHOLDS` 真正贯通到正文（审计 A2-F2）**：`report(s, thresholds = THRESHOLDS)` /
  `verdict(s, thresholds = THRESHOLDS)` 都接受阈值，档位文案由 `crossed(s.percent, thresholds)` 现算；
  扩展里工具与 `/context` 两处都传 `thresholds`。以前只有底栏读 env，把阈值压到 1% 时正文仍写「未到 40%」，
  与 README 的排障通路自相矛盾。默认 3 档的文案逐字不变。补 2 条用例（env=1% 时 `report()` 说已过；
  `verdict()` 自定义两/三档选文案）。

### 发布面

- `peerDependencies["@earendil-works/pi-coding-agent"]` `>=1.0.0` → **`>=1.8.0`**（审计 A2-F22）：
  本包用到的 `ctx.getContextUsage()` / `ui.setStatus` / `registerTool` 形态只在本机 1.8.0 上对拍过，
  下限按实测版本收紧。
### 行为变化

- **只测不催（2026-12-08 审计 §1.3 / D2）**：40/60/80% **自动注入没了** —— 删掉 `turn_end` /
  `agent_before_settle` 钩子、`notice()`、`checkAndInject()`、`PI_CONTEXT_READOUT_ADVICE` /
  `parseAdvice()` / `Advice`，及 `fired` / rearm / `claim` / `observe` 状态。会话里不再出现
  「上下文实测…」消息；交接线催办只由 `pi-auto` 递一条。理由：两套阈值并存会给模型互相矛盾的口径。
- 底栏阈值标记改成按**当前读数现算**（`percent >= 阈值`，不再靠 fired 集合）——读数掉回线下即消失。
  保留：`context_usage` 工具、`/context` 命令、四档判读（<40% 余量充足 / ≥40% 准备交接 /
  ≥60% 优先收口 / ≥80% 立即收口或交接）、`THRESHOLDS` / `crossed()` / `verdict()` / `report()` 导出。

### 内部

- `package.json` 的 `description` 改成纯读数口径（工具 + `/context` + 底栏阈值标记，明确 **不注入提示**）：
  D2 删掉 40/60/80% 自动注入后，原描述「auto-injected factual notices at 40/60/80%」已不实（审计 P2）。

- 测试 22 → 13：删掉注入/advice 用例，新增「不注册注入钩子、不调用 sendMessage」与
  「状态条按当前读数现算」两条回归；工具与命令用例保留。（本批再 +2 ⇒ 15，见上。）
- **判读文案中性化**：`MEANING` / `verdict` / README 不再引用本机 `AGENTS.md` 的「规则 23」条款号（npm 包面向所有
  用户，条款号对别人无意义）。
- `repository` 改指 monorepo（`https://github.com/xiaquwan1001/pi-plugins` + `directory: "context-meter"`）
  并补 `exports`（`.` → 扩展入口）；`homepage`/`bugs` 同步。
- 撤回本 Unreleased 里先前记过的两条（它们描述的东西已随 D2 删除，不再成立）：`PI_CONTEXT_READOUT_ADVICE`
  环境变量 / `options.advice` 工厂选项（含 `off`、JSON 逐档覆盖、坏 JSON 当未设），以及随之而来的
  「测试 17 → 22」增量。

## 0.1.4 — 2026-12-06

- 删掉扩展工厂里往宿主对象挂私有属性（`pi.__contextReadout`）的测试钩子 —— 测试并未使用它，属生产路径里的隐式副作用。
- 新增 `.github/workflows/ci.yml`（`npm test` + `npm run check`）。

## 0.1.3 — 2026-12-05

- 修**自动提示被静默吃掉**：`agent_before_settle` 原本调 `check()` 却丢掉返回值，而 `check()`
  已经把阈值写进 `fired`。于是「第一个看到阈值的钩子是 settle」的会话从此不再提示 40/60/80，
  直到百分比回落重新武装（用仓内 harness 可复现：50% 只走 settle → 注入条数 0）。
  现在观测（`observe`）与认领（`claim`）分离，`turn_end` 与 `agent_before_settle` 走同一条
  `checkAndInject`，只有真正发出提示才标记已提示。回归：新增 settle 边界用例。
- README 清理重复条目；窗口来源改为 `~/.pi/agent/models.json`（provider 原生格式）。

## 0.1.2

- 仓名/包名统一为 `pi-context-readout`（本地目录仍叫 `context-meter`）。
- 窗口跟随 provider 配置：`getContextUsage().contextWindow` 缺失/为 0 时退回 `ctx.model.contextWindow`。
- 状态条不再重复 footer 的百分比，只在跨过阈值后留 `ctx ≥N% ⚠`。

## 0.1.1 / 0.1.0

- `context_usage` 工具、`/context` 命令、40/60/80% 自动注入实测读数（替代模型自估上下文）。
