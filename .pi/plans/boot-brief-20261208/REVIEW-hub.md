## 交付块（先给结论）

```
结论: 采纳 (a) 的最小变体——POST /v1/sessions 增可选 boot:true → spawn env PI_HUB_BOOT=1，只在 201 响应回显；
      但收缩三处：(a1) 不回显到 GET /v1/sessions 行/(b) ?live=1 行、(a2) boot.mjs 零改动、(a3) journal 不加 boot=1。
改动清单: src/server.mjs:1541/1557/1559 (+3 改1) · src/pi-session.mjs:78/143 (+2) · bin/pi-hub.mjs:757-770 (+3，含老 hub 降级 warn)
          README.md:511 (改1) · registry.mjs/attached-session.mjs/boot.mjs/test/boot.mjs = 0 行
契约同步: README.md:511（POST /v1/sessions 请求体与 201 回显）、src/help-text.mjs:181-201（若要写 boot 位则 +1 行，建议不写）、
          test/boot.mjs（0 改，43 条断言原样绿）、新增 registry 层参数化用例 1 条、CHANGELOG.md 一段；安卓客户端 0 影响
风险: 1) attach 路径（桌面 TUI 占着该会话）不 spawn ⇒ 无 PI_HUB_BOOT ⇒ 该目录开机简报静默缺失（registry.mjs:134-141）；
      2) PI_HUB_BOOT 被 bash 工具/子代理孙进程继承 ⇒ 子代理可能二次注入，插件必须复用 PI_SUBAGENT_CHILD/PI_SUBAGENT_DEPTH（pi-auto/src/kit/paths.ts:50-58）；
      3) 字段名泛 + 只认 ===true：客户端传 "1"/1 会静默失效，仅靠 201 回显可观测。
必须写的门禁断言:
      A) stub createSession 捕获 opts：open({id,cwd,boot:true}) ⇒ opts.boot===true；open({id,cwd}) ⇒ opts.boot===undefined；
         且 `grep -c 'boot' src/admin.mjs` 的 boot 相关新增为 0（恢复路径不带）。
      B) `[ "$(grep -c PI_HUB_BOOT src/pi-session.mjs)" = 1 ]` 且该行同时含 this.boot；`! grep -rq PI_HUB_BOOT src/boot.mjs src/admin.mjs src/registry.mjs`。
      C) `git diff --numstat src/boot.mjs` 为空 + `node test/boot.mjs` 仍 43 PASS + `POST /v1/sessions {cwd,boot:true}` 回 201 且 body.boot===true。
分歧: ① B.1 的「GET /v1/sessions 行回显 boot」→ 改为只在 201 回显；② §4 日志 boot=1 → 不加（unit 名已限定，改则动 boot.mjs:16 + help-text:198 + 1 条断言）；
      ③ §5「pi-hub 改 2 处」→ 实际 3 文件 ~10 行；④ F5「只加一个环境标记」需精确为「只新增 PI_HUB=1 这一项」（{...process.env} 透传父环境）；
      ⑤ §4 阴性控制漏了 attach（无 spawn）也表现为「PI_HUB_BOOT 未设」，需文档说明而非当阴性判据。
```

---

# REVIEW-hub.md — 方案 B 的 hub 一侧（只读复核，未实施）

复核对象：`pi-plugins/.pi/plans/boot-brief-20261208/ANALYSIS.md` §2–§4 vs `pi-hub` 现行实现。全部结论附 `文件:行`。

## 1. 事实复核（F1/F3/F5）

| 事实 | 判定 | 证据与精确表述 |
|---|---|---|
| F1 hub 无写方 | **成立**（`src/boot.mjs` 全文无 `writeFile/writeState/mkdir`，grep 无命中；`bin/pi-hub.mjs:669-800` 的 boot 分支只 `console.log`/`exit`）。补一句准确表述：**hub 也没有「读项目文件」的路径**，`prompt` 原文只来自 `parseBootConfig`（`src/boot.mjs:183`），每次运行重读同一份配置，因此物理上不可能「被消费掉」。 | `src/boot.mjs:1-24`（契约注释）、`:183` |
| F2 一条没拉起 | **未复核**：需要 `journalctl --user -u pi-hub-boot.service` 的运行时记录，本轮只给代码侧证据（`live !== true ⇒ hub_too_old` 分支见 `bin/pi-hub.mjs:735-745`），与 F2 描述一致但我不声称验证了日志。 | `bin/pi-hub.mjs:735-745` |
| F3 `prompt:null` 只开不投 | **成立**：`if (decision.prompt)` 才 `promptSession`（`src/boot.mjs:271-282`）；且 `item.prompt \|\| null`，空串同样归 null（`:183`、`:56-63`）。 | `src/boot.mjs:183,271` |
| F5 子进程 env | **成立，但表述要精确**：`env: { ...process.env, PI_HUB: "1" }` —— 是「在父环境之上**新增一项**」，不是「只有 PI_HUB」。所以要加 boot 位只需在同一对象里多一项。 | `src/pi-session.mjs:143` |

F5 的**遗漏面（ANALYSIS 没写，但直接决定 B 的可达性）**：`registry.open()` 在会话文件被别的活 pi（桌面 TUI）持有时走 `AttachedSession`（`src/registry.mjs:134-141`），**根本不 spawn**，所以连 `PI_HUB=1` 都不会有，`PI_HUB_BOOT` 同理缺失。

## 2. 最小性：三种做法的改动点与契约面

| 做法 | 代码改动点 | 对外契约新增 | 测试/文档 | 判定 |
|---|---|---|---|---|
| **(a) POST 增 `boot:true` → env `PI_HUB_BOOT=1`** | 3 文件 ~9 行：`src/server.mjs:1541`（读 body）、`:1557`（传 registry.open）、`:1559`（201 回显）；`src/pi-session.mjs:78`（`this.boot`）、`:143`（env 展开）；`bin/pi-hub.mjs:757-770`（发字段 + 读回显 + 老 hub warn） | **1 个可选请求字段 + 1 个可选响应字段** | README:511 一行；`test/boot.mjs` **0 改**；新增 registry 层参数化用例 1 条；安卓客户端 0（增量字段，老客户端不发也不读） | **选它** |
| (b) 由 `pi-hub boot` CLI 的 per-entry env 直传 | `boot-sessions.json` 增 `env` → `parseBootConfig` 校验（`src/boot.mjs:96-121`）→ `planBootSessions` base 透传（`:176-186`）→ `executeBoot` 解构（`:265`）→ CLI → HTTP 需要「任意 env」字段 → server 还得接受任意子进程 env | **最坏**：把「远程客户端可设子进程环境」暴露给所有持令牌方（可改 `PI_HUB_PI_BIN`/`NODE_OPTIONS`/代理变量），安全面越界 | `test/boot.mjs` 至少 2 条断言要改/加 | 否 |
| (c) 不加字段，常量 prompt（方案 A） | 0 行 | 0（但 `prompt` 变成 C0 常驻配置） | 0 | 否：`prompt=sent` 每次开机恒真（`src/boot.mjs:289`），既不能消费，也无法区分「开机拉起」与「手机手开」（插件没有任何判据），是 ANALYSIS §1 自己否定的 C0 混用 |

补充核实：`piArgs`/`piSpawnSpec` **不能带 env**（`src/pi-spawn.mjs:54-62` 只回 `{file,args,options}`，`options` 只放 `windowsVerbatimArguments`；`src/pi-args.mjs:60` 是纯 argv）。所以任何「env 路线」都必须落在 `src/pi-session.mjs:143`，绕不过这个点 —— (b) 并不比 (a) 省文件，只是多欠一笔安全债。

**禁止项核对**：(a) 不新增第二套幂等/消费状态 —— 无新文件、不写 `boot-sessions.json`、不进 `admin.json`；`boot` 只是 spawn 时刻的输入，没有「已消费」语义。

## 3. 职责越界扫描（有没有让 hub 变成项目内容的生产者/消费者）

| ANALYSIS 原句 | 问题 | 替代落点 |
|---|---|---|
| §3 B.1「并在 `GET /v1/sessions` 行上回显 `boot`（可观测）」 | 把一次性 spawn 输入塞进**会话行的常驻形状**：`AttachedSession.snapshot()` 的注释明确要求与 `LiveSession.snapshot()` **同形**（`src/attached-session.mjs:540-557`），两边都得加；而 live 行的消费者是 boot 自己的判定（`planBootSessions` 只读 `cwd`，`src/boot.mjs:200-206`），没人读 | **只在 `POST /v1/sessions` 的 201 响应回显**（`src/server.mjs:1559`）；列表行/`?live=1` 行都不带（`test/session-paging.mjs:180` 还严格等 `sessions,total,truncated` 三个键，动列表形状是额外风险） |
| §3 B.3「短路路径……发一行让 agent 用 `auto_switch on` 自排活」 | 这行内容是**会话策略文本**，若出现在 hub（哪怕是「默认 prompt 常量」）就是 `rules/memory.md` 的第二份权威 | 留在 pi-plugins。hub 现状正确：无任何默认 prompt（`src/boot.mjs:183`，缺省即 null） |
| §4「`BOOT ok … prompt=none boot=1`」 | 要求 hub 在日志里**记住/推断**「这次是开机拉起」——其实 hub 不需要保存：这些行只出现在 `pi-hub-boot.service` 的 journal 里（`src/boot.mjs:16` 的日志基线就是 unit 直落 journal），单元名已经把集合限定死了 | 不加 `boot=1`；若要强可观测，由 CLI 在收尾打一行 summary（`bin/pi-hub.mjs`，不动 `boot.mjs` 的判定/执行/日志） |

其余（读 `INBOX.md`、拼简报树、`consumed/` 改名、`ledger.jsonl`）**全在 pi-plugins**，hub 侧无对应实现需求 → §2 分层表无越界项，✓。

## 4. 通信对接

- **字段**：`boot`，JSON 布尔，可选，缺省 = false。位置：`POST /v1/sessions` body（与 `cwd/id/name/model` 并列，`src/server.mjs:1540-1557`）。
- **类型容错**：只认 `body.boot === true`，其它（`"1"`、`1`、`null`）当 false，**不新增错误码** —— 理由：它只影响子进程 env，不涉及资源/鉴权约束；与同处 `name`/`model` 的宽松取法一致（`src/server.mjs:1555-1556`）。
- **回显位置**：仅 201 响应顶层 `{session, boot:true}`（`src/server.mjs:1559`）；**`GET /v1/sessions` 行与 `?live=1` 行都不带**。`?live=1` 的消费者是 boot CLI 自己（判 live，`src/boot.mjs:200-206`），带字段纯增形状而无消费方。
- **审计行**：保持 `src/boot.mjs:289` 原样 `BOOT ok id=… cwd=… prompt=sent|none`，不加 `boot=1`。若坚持加，成本必须记账：`src/boot.mjs:16`（契约注释）+ `src/help-text.mjs:198`（对外帮助里的日志格式）+ `test/boot.mjs:246-249`（一条 checkEq 里逐行比 3 行）三处同步，收益为 0（unit 名已标识）。
- **三种组合的降级行为**：

| 组合 | 事实依据 | 行为 |
|---|---|---|
| 新 CLI + **老 hub** | 老 `POST /v1/sessions` 只读 `cwd/id/name/model`（`src/server.mjs:1540-1557`），未知 body 键被静默丢弃，201 无 `boot` 回显 | **照常 open**，CLI 打一行 `BOOT warn boot_env=unsupported（hub 未回显 boot）`，会话被拉起但插件不注入（= 今天行为）。**不许**改成 skip：否则升级期每次开机全跳过，与 F2 的 `hub_too_old` 事故同类（`bin/pi-hub.mjs:735-745`） |
| 新 hub + **老 CLI** | body 无 `boot` → `opts.boot` undefined → env 不含 `PI_HUB_BOOT`（`src/pi-session.mjs:143`） | 与今天完全等价，零行为差 |
| **老插件** + 新 hub | env 多一项 `PI_HUB_BOOT=1`，无人读 | 零行为差（只是环境变量），会话照旧 idle |
| （补充）新 CLI + 新 hub + 桌面 TUI 占着该会话 | `registry.mjs:134-141` 建 `AttachedSession`，不 spawn | env 不存在 → 插件静默；建议 CLI 看到 `body.session.mode === "attached"` 时打 warn（boot 位在这一格**天然不可达**，文档要写明） |

## 5. 代码不膨胀

- **`boot.mjs` 可以零改动**：boot 位是「CLI 每次 open 都携带」的**常量**（`pi-hub-boot.service` 唯一用途就是开机拉起），不是 per-entry 配置 → `parseBootConfig`（`:96-121`）、`planBootSessions`（`:169-235`）、`executeBoot`（`:250-300`）全部不动。关键点：`executeBoot` 调 `openSession({cwd,name,model})`（`:265`），boot 由 **CLI 侧的闭包**补进 HTTP body，`executeBoot` 完全不需要知道它存在 → **不会复制任何 skip reason 或 prompt 分支**。
- **`test/boot.mjs` 现有断言 43 条**（`check(` 5、`checkEq(` 28、`throwsBootConfig(` 10；345 行）。因为 `boot.mjs` 不动，**需要新增 0 条、改写 0 条**。boot 位本身用**一条参数化用例**覆盖在 registry 层：`open({boot:true})` vs 缺省，断言 stub `createSession` 收到的 `opts.boot`（现有注入模式见 `test/registry-evict.mjs:41`、`test/owner-attach.mjs:758-762`）。
- **更薄但等价的思路**：没有。唯一比 (a) 更薄的是「一个字段都不加」，那就退回 (c)。可以再砍的只有「201 回显」（省 `src/server.mjs:1559` 一行）——但代价是把「老 hub 静默丢字段」变成不可观测，**不建议**。反过来要警惕的膨胀源是 (b) 的 `env` 透传（等于给所有持令牌客户端开「任意子进程环境」后门），必须显式否掉。

## 6. 断电/重启语义

- **只在内存**：`boot` 只走 `opts → this.boot → spawn env`（`src/pi-session.mjs:74-78,143`），不落会话文件、不进 `admin.json`（`src/admin.mjs:121-131` 只有 `resumeAfterRestart`）。
- **`resumeAfterRestart` 不会把 boot 带过去**（三道白名单都过关）：
  1. 中断快照 `snapshotLiveSessions` 只取 5 个字段（`src/admin.mjs:201-209`）→ 即使 boot 进了 snapshot 也不会落盘；
  2. `planResume` 候选只取 `{id,cwd,name,sessionFile}`（`src/admin.mjs:249`）；
  3. `applyResume` → `registry.open(item)`（`src/admin.mjs:268-283`）→ `opts.boot` undefined → env 无 `PI_HUB_BOOT`。同理 `requireLive`（`src/server.mjs:858`）也不带。
- **跨天重放的真正承重点是插件**：hub 重启后 registry 全空，次日 timer 再跑一次 → 新 UUID 会话 → `POST boot:true` → env 再次出现；「同一份 INBOX 不二次注入」必须由插件的 `ledger/consumed` 保证（ANALYSIS §3 B.2）。hub 不参与，符合分层。**唯一要守的红线**：别为了「可观测」把 boot 塞进 `snapshot()`（`src/pi-session.mjs:403-419`）——那会同时踩 AttachedSession 同形约束（`src/attached-session.mjs:540-557`），并给未来「顺手把它写进 interrupted.json」留口子。

## 附：本轮的复核限制

- 未跑 `journalctl`、未跑任何测试（只读复核）；上面建议的门禁断言需由 supervisor 在实现 lane 执行。
- 未核实 hub-gaps 的 lane 边界是否需要动：`src/server.mjs` 属 `server` lane、`src/pi-session.mjs` 属 `session`/`ui` lane 白名单（`.pi/plans/hub-gaps/gate.sh:33-45`），而 A3 只判「超出所有 lane 并集」，本次 3 文件都在并集内 → **不需要改 gate.sh 白名单**（跨 lane 混改由 reviewer 人工核，实现时最好单 lane 一气做完）。