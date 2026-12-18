# boot-minimal 独立复核（2026-12-18，只读）

**Verdict**：**PASS-WITH-NOTES**（P0 = 0，P1 = 0，P2 = 9；实现与设计三层真源一致、fail-closed 成立、无新 daemon/协议/状态格式、dry-run 零写盘；下列均为可后续顺手修的口径/边界条目，不阻塞合并或发布）

复核范围（只看主工作树未提交改动，不含 lane H = `ab6577a` / `cac47ea` / `525c64b`）：
- tracked：`pi-taskboard/src/boot.mjs`、`pi-taskboard/src/cli.mjs`、`pi-taskboard/test/boot.test.mjs`、`pi-taskboard/README.md`、`registry.tsv`
- untracked：`pi-taskboard/src/boot-list.mjs`、`pi-taskboard/test/boot-list.test.mjs`、`.pi/plans/boot-minimal-20261218/DESIGN.md`
- host 配置：`~/.config/pi-hub/{boot-list.txt,boot-aliases.tsv,boot-sessions.json}`（复核前后 md5 不变，见 N10/N11 与「只读边界」）
- 设计稿：`.pi/plans/boot-minimal-20261218/DESIGN.md` §2/§5/§6

---

## 1. 重跑命令与读数（全部独立重跑，不采信 REPORT/DESIGN 数字）

| # | 命令 | rc | 读数 | 结论 |
|---|---|---|---|---|
| R1 | `cd ~/pi-plugins/pi-taskboard && node --test 'test/*.test.mjs'` | 0 | `tests 120 / pass 120 / fail 0 / skipped 0`（duration ≈ 7.1s）；`test/boot-list.test.mjs` 单独 13 例、`test/boot.test.mjs` 24 例 | 与期望 120/0 一致 ✅ |
| R2 | `cd ~/pi-plugins && bash tools/verify.sh` | 0 | `SUMMARY pass=12 skip=0 fail=0 mode=fast`；其中 `G5 capabilities=13 violations=0`、`prepublish-scan block=0 advisory=159 strict=0 => ok`、`contract pass=34 fail=0`、`release-face pass=24 fail=0` | 快速门 12/0 且 G5/prepublish-scan 干净 ✅ |
| R3 | `bash tools/verify.sh --tests`（可选，已跑） | 0 | `sessionsTotal` 相关：`release-face --tests pass=20 fail=0`（用例数↔registry 对齐）、`G3 checked=20 declared=8 violations=0`；`SUMMARY pass=14 skip=0 fail=0 mode=full` | 用例数/registry 对拍通过 ✅ |
| R4 | `PI_HUB_TOKEN=$(cat ~/.config/pi-hub/token) node pi-taskboard/bin/taskboard.mjs boot --tick schedule --dry-run --json` | 0 | `list.aliases=5`、`list.missing=false`、`sessionsTotal=12`、`skip` 6 条全 `reason=not_due`（index 2 = 常驻 lob 保活，index 7–11 = 名单 5 项带 `source:"list"`/`alias`）、`willOpen=0`、`stderr` **空** | 与期望一致 ✅ |
| R5 | `taskboard boot --tick boot --dry-run --json`（附加：确认 boot tick 不受名单影响） | 0 | `opened=[pi-hub/pi-hub-server]`，`skipped=live/quota_kickoffs/disabled×2`，**无任何 `source:"list"` 决策** | tick 分工未被名单改动 ✅ |
| R6 | `taskboard boot --help` | 0 | 含 `--list-file F` / `--aliases-file F` / `--no-list` | 与 `bootUsage()` 一致 ✅（见 P2-7） |

---

## 2. 自行设计的阴性控制 / 边界验证（注入临时目录，真实配置零改动）

harness：`/tmp/bootrev/harness.mjs`（直接 `import src/boot.mjs` 的 `runBoot`，注入自定义 `fetchImpl`/`now`/env，不联网）；CLI 级用 `PI_HUB_URL=http://127.0.0.1:9` + `--config/--list-file/--aliases-file/--state` 指向临时目录。**18/18 全部通过**：

| ID | 场景 | 读数 | 结论 |
|---|---|---|---|
| N1 | 名单含未知别名（`--config` 临时目录，CLI 与 harness 各一遍） | `rc=2`，stdout 空，stderr=`taskboard boot: boot-list.txt line 3: 未知别名 NOPE（不在 boot-aliases.tsv，也不是带 .pi/boot 的 ~/NOPE）`，`requests=0`（未触网） | fail-closed ✅ |
| N2 | `@at 2026-02-30T09:00`（日期不存在） | `rc=2`，stderr=`boot-list.txt line 1: boot-list@1 不是合法日期时间："2026-02-30T09:00"`，`requests=0` | fall-closed ✅ |
| N3 | 别名表坏行 `rel ./x` | `rc=2`，stderr=`boot-aliases.tsv line 2: 别名 rel 的路径必须是绝对路径（读到 "./x"）`，`requests=0` | ✅ |
| N4 | 常驻 `every:"*/30 * * * *"` 覆盖名单同名项（at 已过，now=09:05） | 名单项（`source=list`）`reason=covered`；当天只 open 另一名单项 1 个；常驻项自己走 `not_due`，不重复拉起 | covered/不重复 ✅ |
| N4b | 常驻 schedule 项 `enabled:false` 时名单项 | 名单项仍判 `covered` → 不拉起（`opened=0`） | 语义边界，见 P2-2 |
| N5 | 工作区 `lastUsedAt` = now-48h | 名单项仍 `open`（`LIST_MAX_AGE_HOURS=720` 生效）；同一 cwd 的常驻 24h 项按 expired 语义不受影响 | ✅ |
| N6 | `boot-state.json` 预置当天 `{cwd:{kickoffs:5}}`、全局 `limits.kickoffsPerDay:5` | 名单项 `open`（自有配额 20 覆盖全局 5），`quota.kickoffsToday={cwd:5}` | ✅ |
| N7 | 名单项无 `pointers`/`INBOX.md`（dry-run） | `rc=0`，stderr=`BOOT warn no-brief cwd=…（缺可用的 .pi/boot/pointers 与 INBOX.md：拉起的会话无首轮简报）` | ✅ |
| N8 | 名单只有注释/空行；再删掉名单文件 | 两者 `rc=0`、stderr 空、`willOpen=0`；空文件 `list.missing=false`+`aliases=1`，缺文件 `list.missing=true`+`sessionsTotal=0`（非 PASS 假绿：`willOpen=0` 明示） | ✅ |
| N9 | `--no-list`（且名单里故意放未知别名） | `rc=0`、`list.disabled=true`、`sessionsTotal=0`、stderr 空（名单完全不解析、不报错） | ✅ |
| N10 | dry-run 零写盘 | 临时目录内**只有** `a/ boot-aliases.tsv boot-list.txt boot-sessions.json`，`boot-state.json` 未创建；`boot-sessions.json` 字节相等 | ✅ |
| N11 | 非 dry-run 真 tick（假 hub） | `POST /v1/sessions` 1 次、`opened[0]={cwd,source:"list",alias:"pa",id:"sid-x"}`；写出 v2 state，键为 `<cwd>|schedule`；`boot-sessions.json` 与 `boot-list.txt` **字节不变**（运行期叠加、不写回） | ✅ |
| N12 | 名单无 `@at`（now=2026-12-19 09:05） | 展开 `at=2026-12-20T09:00`（下一个本地 09:00） | ✅ |
| N13 | 同一 cwd 名单重复 `pa pa` | 1 条 session + 1 条 warning（`list_duplicate`） | ✅ |
| N14 | `bootBriefUsable` 扫 8 个真实项目目录（5 名单项 + pi-hub-server/limbus-auto/Median） | 8/8 `true` → 当前真实配置不会打 `no-brief` | ✅ |
| N15 | 陈旧 INBOX（mtime=now-48h）+ 无 pointers | `bootBriefUsable=true`，但 pi-auto 会归档陈旧件后记 `boot-brief skip no-brief` | P2-1 |
| N16 | pointers `doc.md:1`，文件首行是空行 | `bootBriefUsable=true`，pi-auto `headLines(1)` 取到空白 → 实际 skip | P2-1 |
| N17 | `PI_TASKBOARD_BOOT_LIST` 覆盖名单路径 | `list.file` = 覆盖路径、`opened=1` | ✅ |

附加 CLI 边界（同一次运行）：
- `--aliases-file <不存在>` → 别名表按空表、回退 `~/<name>`，名字解析不到 ⇒ `rc=2` + `boot-list.txt line 2: 未知别名 pa…`（fail-closed 未被绕过）✅
- `--list-file <不存在>` → `rc=0`、`list.missing=true`、`sessionsTotal=0`、stderr 仅 hub 警告（静默空名单）；见 P2-3
- `--list-file` 存在但 hub 不可达 → `rc=0`、名单项 `skip reason=hub_unreachable`（仍是 `source=list`，fail-safe 口径与既有 boot 一致）✅
- 真实 `~/.config/pi-hub/{boot-list.txt,boot-aliases.tsv,boot-sessions.json}` 复核前后 md5 完全一致（`1f8f1679b49e90b7b6f0730c8ea1309a` / `f21f33250180f0db783ab304981b34ac` / `9b3d8e2983d554fdba68fed31a9068ce`）✅

---

## 3. 代码审查判据逐条

**Correct（已核对成立）**
- **三层真源真落地**：L1 `<cwd>/.pi/boot/{pointers,INBOX.md}` 只读不改（`src/boot.mjs:655` `bootBriefUsable` 仅 `readFileSync`）；L2 名单+别名表一处真源（`src/boot-list.mjs:15/16` `BOOT_LIST_FILE`/`BOOT_ALIASES_FILE`，`runBoot` 同目录推导 `boot.mjs:917-965`）；L3 `taskboard boot` 内合并（`boot.mjs:982` `mergeBootSessions`）→ 既有 `planBootSessions`（`boot.mjs:535+`）。
- **运行期叠加、不写回 JSON**：写盘面只有 `writeBootState`（`boot.mjs:1236`），名单项只进内存 `sessions`；N11 实测 `boot-sessions.json`/`boot-list.txt` 字节不变。`--json` 新增 `list`/`sessionsTotal`（`boot.mjs:1254-1255`），README `:137` 口径一致。
- **fail-closed**：别名表/名单解析错均 `BOOT_EXIT_CONFIG=2` 且在触网之前 return（`boot.mjs:938-978`）；N1/N2/N3 实测 `requests=0`。未知别名回退 `~/<name>` 需真含 `.pi/boot/pointers` 或 `INBOX.md`（`boot-list.mjs:149-160`），不静默跳过。
- **不新增 daemon/协议**：diff 只动 `boot.mjs` / `cli.mjs` / 新 `boot-list.mjs` + 文档 + `registry.tsv`；`systemd/` 零改动；`POST /v1/sessions` 仍只带 `boot:true`（N11 `opened` 无 prompt）；boot-state v2 / boot-sessions v1 / `prompt_deprecated` 语义零改动（`normalizeBootSession` 是原逻辑的机械抽取，`boot.mjs:416-458` 与 `git diff` 逐行对齐）。
- **与现有 boot 语义兼容**：名单项也走同一判定链（N4/N5/N6 验证 `covered`/`expired`/`quota` 顺序与 README `:124` 一致）；`covered` 位置在 schedule 之后（`boot.mjs:565-571`）；`bootStateKey` 仍是 `<realCwd>|<tick>`（N11 写入键 `…|schedule`）。
- **测试是真断言**：`test/boot-list.test.mjs` 13 例共 68 处 assert，无空断言/无 `assert.ok(true)`；每条都断言具体值（如 `assert.equal(data.opened.every((x) => x.source === "list" && x.action === "open"), true)`、`assert.equal(requests.length, 0)`、`assert.match(res.stderr, /boot-list\.txt line 1:.*nope/)`）。`test/boot.test.mjs` 只增 3 行夹具（给旧用例补 pointers 以免新 `no-brief` warn 破坏其 `stderr===""` 断言），未删断言。
- **README/registry/CHANGELOG 口径**：README `:106-114`/`:137`/`:159-160` 与实现一致（常量 720/20、`--list-file`/`--aliases-file`/`--no-list`、`list`/`sessionsTotal`）；`registry.tsv` 用例数 `107→120` 与实际 120 一致，且 `package.json` 仍 0.3.5 未 bump 在 registry「本地工作树未 bump」栏有明确记录（`boot-minimal：boot-list 名单（…）用例 107→120`），**属有意未 bump**（与 lane I / mailbox 收敛两笔先例同栏同写法）——见 P2-5 仅缺 CHANGELOG 条目。
- **G5/prepublish-scan**：`verify.sh` + `--tests` 双跑均 `violations=0` / `block=0`（DESIGN §6 所述两处修复——注释去本机 home、`expandHome("~", env)`——在代码里可见：`boot.mjs:967`、`boot-list.mjs` 无硬编码路径）。

---

## 4. Findings

### P0
无。

### P1
无。

### P2-1 `bootBriefUsable` 与 pi-auto `boot-brief` 判据不同口径（只影响 warn 精确性，false negative）
- 位置：`pi-taskboard/src/boot.mjs:655-674`（`if (inbox && inbox.trim()) return true;` 在 `:657`，无 mtime 判断；指针只判「整文件非空」，不做 `headLines(n)` 截取）
- 证据：`pi-auto/src/units/boot/index.ts:118-135` 对 `mtime > 24h` 的 INBOX 走 `claim` + `skip("inbox-stale")` 后**不投指令**，只靠 pointers 撑简报；`pi-auto/src/policy/boot-brief.ts:59,84-86` 用 `headLines(text, lines)` + `usable = text.trim().length>0`。
- 实测：N15（陈旧 INBOX + 无有效 pointers）`bootBriefUsable=true`；N16（`doc.md:1` 且首行空）`bootBriefUsable=true`。两种情况下 taskboard dry-run 不打 `no-brief`，而真实 `boot-brief` 会 `skip no-brief`——「睡前核对一屏」的预告与次日事实不符。
- 最小修：`bootBriefUsable` 的 INBOX 分支加 `statSync(inboxPath).mtimeMs` 24h 判断（复用 `BOOT_INBOX_STALE_MS` 同值 24h 常量），指针分支用 `headLines(text, Math.min(n, 200))` 再 `trim()`；或直接把该判据上提到 `pi-auto` 的 `contract` 导出供 taskboard 调用（避免第二份实现漂移）。
- 影响面：当前 8 个真实项目 N14 全 `true`，暂无现网误报/漏报。

### P2-2 `covered` 集合不看常驻项 `enabled`（禁用常驻项会把同名名单项一起吞掉）
- 位置：`pi-taskboard/src/boot.mjs:634-639`（`for (const item of permanent) { if (bootTickOf(item) === "schedule") covered.add(realpath(item.cwd)); }`），`planBootSessions` 的 `covered` 判定在 `disabled` 之前（`:568`）。
- 实测 N4b：常驻 `{cwd:a, every:"*/30 * * * *", enabled:false}` + 名单 `a` → 名单项 `reason=covered`、`opened=0`。用户「停掉常驻保活」+「今天点名一次」的组合下，点名会被静默吞掉。
- 最小修：`if (bootTickOf(item) === "schedule" && item.enabled !== false) covered.add(...)`（一行），并补一条用例。

### P2-3 显式 `--list-file` / `PI_TASKBOARD_BOOT_LIST` 指向不存在文件时静默空名单
- 位置：`pi-taskboard/src/boot.mjs:957-964`（`ENOENT` 一律当空）
- 证据：CLI 实测 `--list-file <不存在>` → `rc=0`、`sessionsTotal=0`、stderr 仅 hub 警告；拼写错误会表现为「今晚什么都没拉」且 timer journal 无痕迹（只有 `--dry-run` 的 `list.missing=true`/`list.file` 可看出）。
- 最小修：仅当路径来自显式 flag/env（非默认推导）却 ENOENT 时 `appendErr(... list_path_missing ...)` 退 2；或在 `list.missing` 为真且来源显式时补一行 `BOOT warn list_missing file=…`。默认路径不存在保持静默（向后兼容不变）。

### P2-4 覆盖项在 `at` 之前显示 `not_due` 而非 `covered`（DESIGN §5 S2 验收的「lob 显示 covered」当前看不到）
- 位置：`pi-taskboard/src/boot.mjs:562-571`（schedule 判定先于 `coveredBy`）；`planBootSessions` 决策对象也未带 `coveredBy`（`:555-562`）
- 证据：R4 真实 dry-run 中 index 7（`alias=lob`，被 index 2 常驻 `*/30` 覆盖）显示 `reason=not_due`，`covered` 只在 `at` 过了之后出现（N4 复现）。README `:124` 已按此顺序明示，故不算文档错误，但睡前核对的「会不会被常驻项吞掉」这一信息在 `not_due` 时不可见。
- 最小修（可选）：`base` 里带上 `...(item.coveredBy ? { coveredBy: item.coveredBy } : {})`，dry-run JSON 即可一眼看出该名单项是 covered 语义（不动判定顺序、不动 reason）。

### P2-5 `CHANGELOG.md` 无 boot-minimal 条目（版本有意未 bump，release 前需补）
- 位置：`pi-taskboard/CHANGELOG.md:3`（最新条目仍是 `0.3.5 — 2026-12-18（lane H + caret）`）
- 证据：`package.json` 仍 `0.3.5`；`registry.tsv:95` 在「本地工作树未 bump」栏已按先例登记 `boot-minimal：boot-list 名单（… 用例 107→120）` ⇒ 未 bump 有意且口径自洽；但 CHANGELOG 是随包发布文档，本次新增的 `boot-list.mjs`/两个 env/flags 在 CHANGELOG 中无任何记录。
- 最小修：下次 bump（0.3.6）时在 CHANGELOG 顶部补条目（或现在就开 `## Unreleased` 段记 `boot-list` 名单 + 用例 107→120 + 两处 G5/prepublish 修复）。

### P2-6 `cli.mjs` 的 usage 行漏了 `--aliases-file`
- 位置：`pi-taskboard/src/cli.mjs:167`（只有 `[--list-file F] [--no-list]`）；`bootUsage()`（`src/boot.mjs:838-840`）与 README `:108` 都有 `--aliases-file`
- 证据：`taskboard --help` 少一个可用 flag（R6 vs `taskboard boot --help`）。
- 最小修：`:167` 行补 `[--aliases-file F]`。

### P2-7 DESIGN.md 自身若干口径漂移（文档侧，非实现缺陷）
- `DESIGN.md` §2 写「`--at` 供生成器/命令写入」——实现无 `--at` flag（`bootUsage()` 只有 3 个新 flag），生成器若照文档写会失败。
- `DESIGN.md` §2 写常量 `DEFAULT_LIST_AT=09:00` —— 实现导出名是 `DEFAULT_LIST_TIME`（`src/boot-list.mjs:18`）。
- `DESIGN.md` §6 写「`test/boot-list.test.mjs` 11 例」—— 实际 13 例（`grep -c '^test(' = 13`；107+13=120 才对上，`107→120` 本身正确）。
- 最小修：改 DESIGN 三处措辞/数字（或补 `--at` 实现，但按「防扩张」原则建议改文档为「无 `--at`，时间只由名单文件表达」）。

### P2-8 工作树里有与 boot-minimal 无关的已暂存改动（提交卫生风险）
- 位置：`pi-plugins-ecosystem/test/catalog.test.mjs`、`pi-plugins-ecosystem/test/status.test.mjs`（`git status` 显示 `MM`，即 index 里已有改动）
- 证据：diff 为 `pi-mailbox@0.12.6→0.12.7`、`pi-undo-stack@0.1.8→0.1.9`，与 `pi-plugins-ecosystem/catalog.json:25` 的现有版本一致——属另一条线（版本对拍修正），**不是 boot-minimal 改的**；但它们已 staged，任何 `git commit`（含只 `git commit -a`）都可能顺手带入。
- 最小修：提交 boot-minimal 时只 `git add pi-taskboard/... registry.tsv`（或先 `git restore --staged` 那两文件），并在提交信息注明不含 lane H / ecosystem。

### P2-9 少量测试覆盖缺口（非阻塞）
- 缺「名单缺失时既有常驻项原样保留」的回归守卫（现有 `runBoot: missing list file…` 用 `sessions: []`，等价性较弱）；我在 R4/R5 用真实配置手工确认了 7 条常驻项完好（`sessionsTotal=12 = 7 + 5`）。
- 缺「非 dry-run 不写回 `boot-sessions.json`/不消费名单文件」的自动化断言（N11 已手工验证）。
- 缺「常驻项 `enabled:false` + 名单同名」用例（对应 P2-2）。
- 最小修：把 N11 的「bytes unchanged」与「missing list 保留常驻项」各加一条断言进 `boot-list.test.mjs`。

---

## 5. 边界（未验证 / 明确不覆盖）

- **未跑真实拉起**：全程未执行非 `--dry-run` 的真实 `taskboard boot`（不建会话、不写 `~/.config/pi-hub/boot-state.json`、不动 systemd timer）；`POST /v1/sessions` 只在假 hub（N11）验证。
- **未验证明日 09:00 的真实行为**：真实名单 `@at 2026-12-19T09:00` 相对当前时间（2026-12-18 23:47+）是未来，所以 R4 全部 `not_due`；「at 过后 lob 走 `covered`、其余 4 项 open」只在临时目录 + 注入时钟（now=2026-12-19 09:05）下验证过（N4/N5/N6）。
- **未验证 pi-auto 侧真投递**：`bootBriefUsable` 只做文件判据比对（读了 `pi-auto/src/policy/boot-brief.ts` 与 `units/boot/index.ts` 源代码），未真启动会话观察 `boot-brief` 审计行。
- **未验证 systemd timer 路径下的实际 invoke**（`systemctl --user` 未调用）；`prepublish-scan` advisory（159 条 external-project/agent-dir）未逐条审（`block=0` 已过门）。
- **未推翻任何已发布/已提交范围**：lane H（`cac47ea`/`ab6577a`/`525c64b`）只作为前置依赖读过，未复核其内容；也未检查 `pi-plugins-ecosystem` 那两处 staged 改动的正确性（仅指出它们在 index 里）。
- **临时文件**：harness 在 `/tmp/bootrev/`，临时目录在 `$TMPDIR`（`~/.cache/pi-tmp/bootrev-*` 与 `tmp.*`，已清理）；除本 `REVIEW.md` 外未改任何仓内/配置/状态文件。

---

## 6. 交接处置记录（2026-12-18 23:55）

- P0/P1 = 0，无阻塞项；reviewer verdict **PASS-WITH-NOTES**。
- 顺手修：**P2-2**（`mergeBootSessions` 仅 `enabled !== false` 的常驻 schedule 项覆盖名单项 + 补断言）、**P2-4**（决策对象带 `coveredBy`）、**P2-6**（`taskboard --help` 补 `--aliases-file F`）、**P2-7**（DESIGN 两处口径/数字修正：无 `--at`、`DEFAULT_LIST_TIME`、13 例）；**P2-9** 部分补断言（disabled 常驻不吞名单项）。
- 未改：P2-1（需与 pi-auto contract 对齐，当前 8 项目全 true）、P2-3（默认/显式缺失名单策略，留待后续）、P2-5（CHANGELOG 待 0.3.6 bump 时补）、P2-8（ecosystem 两文件属并发 lane，本提交不触碰）。
- 复核后重跑：`node --test 'test/*.test.mjs'` = 120/120 pass；`tools/verify.sh --tests` = pass=14 skip=0 fail=0（RC=0）；真实 dry-run = aliases=5 / sessionsTotal=12 / willOpen=0 / stderr 0 B，lob 项显示 `coveredBy=permanent`。
