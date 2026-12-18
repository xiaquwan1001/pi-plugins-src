# boot-minimal：最小化拉起形态设计（2026-12-18）

**状态**：已实现（2026-12-18 深夜，S1/S2/S3 全部落地；见文末「实施记录」）｜**范围**：pi-taskboard `boot` + host 配置 + 项目侧 `.pi/boot` 约定
**目标**：日常只说一个「名单」，系统在约定时间把名单里的项目各拉起一个会话，会话凭项目自己的入口自主开工——不写路径、不写任务、不写每日 JSON。

---

## 1. 先看现状为什么重

拉起实际只有 4 个零件：`taskboard-boot-schedule.timer`（每 5 分钟）→ `boot-sessions.json` 条目（`cwd` + `at`/`every`）→ hub `POST /v1/sessions {boot:true}` → pi-auto `boot-brief` 读项目 `.pi/boot/{INBOX.md,pointers}` 投首轮。

昨晚的负担来自把四个变量都放进「每日输入」：

| 今天的做法 | 问题 | 最小形态里归谁 |
|---|---|---|
| 每条 JSON 写 `cwd`/`name`/`at`/`windowMinutes`/`maxAgeHours`/`limits` | 一条 10 行；日期每晚改 | 名单层：只需名字（时间可缺省） |
| 每项目写 1.6–2.5 KB `INBOX.md` 说明今天做什么 | 与项目台账/PLAN/STATUS 重复；24h 过期且一次性消耗 | 项目自述层（长期 pointers）+ 少数当日特指才写 INBOX |
| `prompt` 字段写长指令 | 字段已废弃、解析后忽略（`prompt_deprecated`） | 不写 |
| 项目缺 `.pi/boot/pointers` | 拉起来也没首轮消息，空转被 reap | 项目自述层一次配好 |

实测（2026-12-18）：5 条最小条目 `{"cwd":"…","at":"2026-12-19T09:00"}` 经 `parseBootConfig` + `planBootSessions`（now=12-19 09:01）**warnings=[]、5/5 open** —— 调度器本来就不需要那些字段。

---

## 2. 形态：三层，每层一个真源

```
L2 名单（用户唯一日常输入）        ~/.config/pi-hub/boot-list.txt
        │  alias → cwd
        ▼
L3 调度器（常驻，不改 daemon）      pi-taskboard boot
        │  合并：boot-sessions.json（常驻项） + 名单（虚拟 at 项）
        ▼
L1 项目自述（长期/一次性）           <cwd>/.pi/boot/pointers  [长期]
                                     <cwd>/.pi/boot/INBOX.md  [可选，一次性]
```

### L1 项目自述（长期，一次配好）

- **必需：`<项目>/.pi/boot/pointers`**，一行一条 `path[:N]`（沿用 pi-auto 现有语法），3–5 条，指向「开工先读什么」：
  - 优先稳定入口：`AGENTS.md:N`（若它约定了「当前工作面 = TODO-<最新日期>.md」）、`TASKS/NEXT.md:N`、`docs/STATUS.md:N`、`.pi/taskboard-pointer.md:N`；
  - **只读文件头部 N 行**（默认 20，上限 200）——指向「文末的下一轮候选」读不到，要么改指头部入口，要么当日 INBOX 补一句。
  - 已配好：lob（原有）、y700、pi-hub（稳定化）、pi-plugins、cross-project-gate。
- **可选：`INBOX.md`** 只装「今天不在项目台账里的临时指令」。它是一次性消耗品：认领即 rename 到 `state/auto/boot-consumed/`，`mtime` 超 24h 当陈旧件只丢指令、仍投 pointers（现有机制，不改）。
- **项目自述不新增语法**：不解析 AGENTS/STATUS 标题层级、不引入 front-matter、不自动写 INBOX。

### L2 名单（用户唯一日常输入）

文件：`~/.config/pi-hub/boot-list.txt`（`PI_TASKBOARD_BOOT_LIST` 可覆盖，`--no-list` 关闭；不存在=空，向后兼容）。

格式（纯文本，最小）：

```
# 注释行
@at 2026-12-19T09:00
lob y700 pi-hub plugin cross-gate
```

- 正文 = 项目别名，空白（空格/换行）分隔；一行也支持 `2026-12-19T09:00 lob y700` 的带时间写法。
- `@at` 缺省时用「下一个本地 09:00」（实现常量 `DEFAULT_LIST_TIME`）；时间只由名单文件表达（无 `--at` flag）。
- **别名解析**（一处真源，`~/.config/pi-hub/boot-aliases.tsv`，两列 `alias<TAB>绝对路径`）：
  - 先查别名表；否则 `~/<name>` 若是目录且含 `.pi/boot/pointers` 则接受；都失败 = **报错（列出未知名）**，不静默跳过。
  - 初始别名 5 条：`lob→lobcorp-remake-rs`、`y700→y700-elden`、`pi-hub→pi-hub`、`plugin→pi-plugins`、`cross-gate→cross-project-gate`。
- **过期/消费语义**（复用现有状态，不新增账本）：
  - 每条展开成 `at` 项后走现有判定：`not_due → live → expires(maxAgeHours) → quota → open`；
  - 某条 at 已 `lastRun >= at` 即 `ran_recently`，不会重复拉；at 后 23h 外 `expired_at`；
  - 文件保留不自动删；改名单（新 at/新名字）自然成为下一次预约。**不做文件消费/归档**（避免调度器改用户输入）。

### L3 调度器（在 pi-taskboard 内，最小改动）

- 新增纯模块 `src/boot-list.mjs`：`parseBootList(text, {aliases, now})` → `{items:[{cwd, at, source:"list", alias}], errors, warnings}`；别名/时间解析全纯函数、可单测。
- `runBoot`：读 `boot-sessions.json` **并** 展开名单 → 合并 sessions → 现有 `planBootSessions`：
  - **去重规则**：同一 `cwd` 若已有常驻 `every`/`boot` 时间表（如 lob 的 `*/30` 保活），名单项标 `covered` 不再生成额外条目（避免共用 `cwd|schedule` last-run 键互相干扰）；
  - 同一 `cwd` 名单出现两次 → 只留一条；
  - 名单项的 `limits.kickoffsPerDay` 取宽容值（如 20），避免被「该 cwd 当天已有 5 次保活」挡住 09:00 那一次；
  - `source` 字段进 dry-run JSON 输出（`boot-sessions` / `list`）。
- 可观测性：
  - `taskboard boot --tick schedule --dry-run [--json]` 逐项打印 `source`、`open/skip+reason`，并在无可用 pointers 时打 `warn no-brief cwd=…`（今天只能事后在 `audit.log` 看 `boot-brief skip no-brief`）；
  - 实际 tick 的 stderr 落 journald（timer 已有），不加新日志文件；
  - 收工播报沿用 pi-auto `boot-done`（微信摘要）。
- 不改：`/v1/*` 协议、pi-auto boot-brief 协议、boot-state v2 格式、boot-sessions.json v1 字段（名单是运行期叠加，不写回 JSON）。

### L4 反馈（用户怎么知道「拉了/没拉」）

- 睡前一条：`taskboard boot --tick schedule --dry-run` 一屏 = 每个名字 `open` 或 `skip(reason)`；
- 早上：每个项目收工 `auto_switch off` 带 `note/next` → 现有微信 `【完成】<目录> · <HH:MM>` 播报；
- 异常：未知别名/缺项目目录/坏 JSON 走 boot 的 exit 2 或 stderr warn，timer journal 可查（`journalctl --user -u taskboard-boot-schedule`）。

---

## 3. 明确不做（防扩张）

- 不做新 daemon / 新 timer（沿用 `taskboard-boot-schedule.timer`，每 5 分钟）。
- 不把任务书写进名单（名单只回答「拉谁、何时」；做什么由项目工作面决定）。
- 不自动生成 INBOX（当天特指时手写，或由当轮会话写进项目台账）。
- 不解析项目文档文法、不自动选「最新 TODO 文件」；由项目自己在 pointers 里给稳定入口。
- 不替代 pi-auto `auto_switch` / `session_handoff` / taskboard pump。

---

## 4. 用户视角的最小白话

1. 一次配好：项目 `.pi/boot/pointers` + `boot-aliases.tsv`（5 行）。
2. 每天一条名单（一个文件，一行）：
   ```bash
   printf '@at 2026-12-19T09:00\nlob y700 pi-hub plugin cross-gate\n' > ~/.config/pi-hub/boot-list.txt
   ```
   或直接 `lob y700 pi-hub plugin cross-gate`（缺省下一个 09:00）。
3. 某项目当天有额外口径 → 才给它写 `.pi/boot/INBOX.md`（3–5 行）。
4. 核对：`taskboard boot --tick schedule --dry-run`。
5. 退出：清空名单即可；常驻项（boot/every）仍在 `boot-sessions.json`，不受影响。

---

## 5. 实施切片（获批后）

| 切片 | 改动面 | 验收 |
|---|---|---|
| **S1** pi-taskboard list 原语 | `pi-plugins/pi-taskboard/src/boot-list.mjs`（纯解析/别名）、`src/boot.mjs`（合并/covered/limits/dry-run source）、`src/cli.mjs`（`--list-file`/`--no-list`）、`test/boot-list.test.mjs` | 单测：5 名 → 5 open；别名表/fallback/未知名 error；重复名去重；existing every covered；`@at` 缺省=下一个 09:00；at 过期不跑；空名单 SKIP 非 PASS；坏 JSON/坏别名 exit 2；`tools/verify.sh --tests` 绿 |
| **S2** host 配置 | `~/.config/pi-hub/boot-aliases.tsv`、`boot-list.txt`；把昨晚 5 条临时 `at` 从 `boot-sessions.json` 移进名单（保留 boot/every 常驻项）；`boot-sessions.json` 回退到常驻项 | `taskboard boot --tick schedule --dry-run` 展开 5 项、其中 lob 显示 covered（或名单语义明示）；`--json` 可机读 |
| **S3** 项目侧与文档 | 5 项目 pointers 补齐/稳定化（已做）；`pi-taskboard/README.md` boot 段 + `~/pi-plugins/.pi/memory` 写用法；`gateplan check` | 5 项目 pointers 非空可读（dry-run 无 `no-brief` warn）；README 示例即 S2 实测命令 |

**开工前置**：`capability-converge3-20261218` 的 lane H 在途写面含 `pi-taskboard/src/boot.mjs` 与 `pi-taskboard/test/**`（见该计划 `expected-paths.txt`），S1 必须等它收口后再动，避免同文件域冲突。（2026-12-18 23:42 已收口为 `ab6577a`/`cac47ea`，前置满足。）

**设计上需用户拍板的两点（有推荐，可直接按推荐）**：
1. 缺省时间语义：推荐 **`@at` 缺省 = 下一个本地 09:00**（名单只需名字）；备选 = 必须显式写时间（更无魔法）。
2. 名单是否自动消费：推荐 **不消费、保留 + 幂等**（靠 `at` 的 `ran_recently` 防重跑，改名单即下次）；备选 = 全部跑完自动归档并清空。

---

## 6. 实施记录（2026-12-18，按推荐值落地）

- **S1 pi-taskboard**：`src/boot-list.mjs`（`nextLocalAtString` / `parseAliases` / `parseBootList`，缺省 `@at`=下一个本地 09:00）；`src/boot.mjs`（`normalizeBootSession` 抽出、`mergeBootSessions` 含 `coveredBy:"permanent"`、`bootBriefUsable` + `no-brief` warn、名单读取/别名表/错误退 2、dry-run `source`/`list`/`sessionsTotal`、`--list-file`/`--aliases-file`/`--no-list`）；`src/cli.mjs` 转发 flags；`test/boot-list.test.mjs` 13 例 + `test/boot.test.mjs` 补一行（测试 107→120）；README boot 段/环境变量表；registry.tsv 用例数 107→120。
- **S2 host**：`~/.config/pi-hub/boot-aliases.tsv`（5 别名）、`boot-list.txt`（`@at 2026-12-19T09:00` + 5 名）；`boot-sessions.json` 去掉 5 条临时 at、只留 7 条常驻；实跑 `taskboard boot --tick schedule --dry-run --json`：`list.aliases=5`、`sessionsTotal=12`、6 条 schedule 决策全 `not_due`（Human 行带 `source=list alias=…`）、stderr 空。
- **S3 项目侧**：5 项目 `.pi/boot/pointers` 齐；pi-plugins/cross-project-gate 的 `.pi/boot/` 写入 `.git/info/exclude` 防 `git clean -fd`。
- **门**：`node --test 'test/*.test.mjs'` 120/120 → `bash tools/verify.sh` fast 12/0（修复二处：注释去掉本机 home 路径防 prepublish-scan block、`expandHome("~", env)` 替内联 homeDir 防 G5 path-json-io）。
- **并发提醒**：已 `mailbox-send --session-id 3f1aa61c…`（pi-plugins 会话）告知本批未提交改动不属 lane H、勿带进其提交/发布（`id=boot-minimal-coord-20261218`）。
