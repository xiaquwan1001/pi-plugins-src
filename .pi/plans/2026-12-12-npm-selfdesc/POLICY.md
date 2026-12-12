# 写作口径（POLICY）— 自研 npm 包的「无本机 prompt 自解释」标准

> 目标读者：**拿到这个包、但没装我们其它插件、也没读我们全局 AGENTS.md/rules/memory 的人（或模型）**。
> 判据来源：`../2026-12-12-npm-selfdesc-audit/AUDIT.md`。门禁：`./gate.sh <包目录>`（必须 exit 0）。

## 1. 五条硬要求（gate 检查 A/B/C/D；E 人工）

| 判据 | 要求 | 门禁怎么判 |
|---|---|---|
| **A 装得上** | README 有 `## 安装` 段，给 `pi install npm:<包名>`；库型包给 `npm i <包名>` + 一句「本包不单独启用」 | grep `pi install ` / `npm i ` / `不单独启用` |
| **B 用得上** | 有「环境变量」表，表头必须含 **默认**，行首写完整变量名 `PI_…`；代码里读到的每个 `PI_*` 都要在 README 出现（跟宿主走的才可登记 `allow-undeclared-env.txt` 并写理由） | 表头 + 行首 + 变量全覆盖 |
| **C 出问题找得到** | 有「已知限制 / 排障（失败看哪里）」段，且状态/日志路径写成 `<agentDir>/state/<pkg>/…` 或 `~/…`；确实没有文件的包写一句「无状态文件：…」 | grep 关键词 + 路径模板 |
| **D 换机器能用** | 不出现本机专有事实：项目名（如 `PiliPlus`）、`/home/<某人>`、`/usr/bin/node`、`/Users/…`；平台假设（`/proc`、systemd、某发行版）必须写明**非该平台时退化成什么** | 4 类正则 0 命中 |
| **E 三处一致**（人工） | `package.json` 的 description、README 首段、工具 `promptGuidelines`/`promptSnippet` 说的是同一件事，且**默认行为一致**（例：description 不能主打 warnings 而默认是 block） | 人工核对 |

## 2. 环境变量表（照抄这个形状）

```markdown
## 环境变量

| 变量 | 默认 | 关掉 / 改法 |
|---|---|---|
| `PI_XXX_MODE` | `block` | `off` 关闭；`warn` 降级为提示 |
| `PI_XXX_TIMEOUT_MS` | `5000` | 任意正整数毫秒；`0`/空/非法回落默认 |
```

- 「默认」一列必须写**真值**（读代码确认，别抄旧文档）；写不出的就说明「未设置」。
- 「关掉/改法」一列必须回答：读者想关掉它怎么做（`off` / 不设 / 置 `0` / 删键）。
- 只有 1–2 个变量也要成表，不要藏在正文句子里。

## 3. 路径写法

| 场景 | 写法 |
|---|---|
| 状态 / 队列 / 审计 | `<agentDir>/state/<pkg>/…`（`<agentDir>` 默认 `~/.pi/agent`，一句话说清） |
| 用户级配置 | `~/.config/<name>/…` |
| 日志 | `<agentDir>/state/<pkg>/*.log`，或 `~/…` |
| **禁止** | 裸相对路径（`state/auto/audit.log` 会让人以为在 cwd 下）、本机绝对路径 |

## 4. 排障段（照抄这个形状）

```markdown
## 排障（失败看哪里）

| 现象 | 看这里 |
|---|---|
| 没反应 / 没叫醒 | `<agentDir>/state/<pkg>/audit.log`（`rg '"kind":"xxx"'`） |
| 挂住不结束 | `<agentDir>/state/<pkg>/<pid>.json` 里的 `phase` / `deadlineAt` |
```

## 5. 硬边界（踩了就退回）

1. **只改文档**：`README.md`、`CHANGELOG.md`、`package.json` 的 `description`。
   不改源码、不改版本号（除非某条就是因为版本号写错）、不改行为、不加新功能说明。
2. **不 commit**：由父会话统一提交（同仓并发 commit 会抢 index）。
3. **不改别人负责的包**（见 `PLAN.md` §1 的 lane 边界）。
4. 语言：中文正文（与现有 README 一致），保留专有名词原文；不写「AI 生成」、不写内部批号。
5. 举例优先给**可复制命令**（`pi install npm:…`、`rg …`），不要只写「可以配置」。
6. 本机专有现场（`PiliPlus-apk`、某次事故日期里的项目名）改成中性描述（「某下游 Flutter 项目」），
   历史事实与数字可保留，但不得让别的机器误读成前提。

## 6. 交付

- 每个 lane 跑 `bash .pi/plans/2026-12-12-npm-selfdesc/gate.sh <自己负责的包…>`，**必须 exit 0**。
- 包内有测试的（`test/` 或 `npm test`）跑一遍，确认文档改动没碰到行为断言。
- 报告落 `.pi/plans/2026-12-12-npm-selfdesc/REPORT-<lane>.md`：改动文件清单、gate 前后读数、E 类人工结论、残余。
