# 开机简报（方案 B）实施报告

日期：2026-12-08 实施 / 2026-12-09 首次真实开机验证　状态：**已上线并生效**
方案与裁定：同目录 `ANALYSIS.md`（v2）、`REVIEW-hub.md`、`REVIEW-plugins.md`

## 1. 落地清单

| 层 | 改动 | 提交 |
|---|---|---|
| pi-hub | `POST /v1/sessions` 可选 `boot`（只认布尔 true）→ `liveSessionEnv()` 给子进程 `PI_HUB_BOOT=1`；201 回显真生效值；`pi-hub boot` 发 `boot:true`，对「无回显（老 hub）」/「attached（不 spawn）」/「配置里仍有 prompt（双投）」各打一条 warn，且两者都不产生 skip；`src/boot.mjs` **零改动**（43 条断言原样绿）；新增 `test/boot-flag.mjs`（10 条）接进 `hub-gaps` registry lane | **未提交**（见 §4） |
| pi-plugins | `pi-auto` 新增 `src/policy/boot-brief.ts`（90 行纯函数）+ `src/units/boot/index.ts`（150 行）+ `kit/paths.ts#bootConsumedRoot` + `WakeKind "boot"` + 入口 6 行；README 改「拉起不归我、拉起后那一句归我」并新增边界段；`registry.tsv` 补 boot-brief 摘要；新增 `test/boot-brief.test.mjs`（14 条，全包 65→79 绿，`tsc` 绿） | `aa51bd4` |
| 项目侧 | `Median/.pi/boot/pointers` = `NEXT-ROUND.md:45`；`y700-elden/.pi/boot/pointers` = `TASKS/NEXT.md:18` + `TASKS/UPSTREAM.md:12`；`lobcorp-remake-rs/.pi/boot/pointers` = `docs/STATUS.md:12`。**INBOX.md 默认不存在**（要留一次性指令时自己建） | 三仓内未跟踪文件（约定为项目自维护） |

简报实测体积：Median 4.6 KB / y700 4.6 KB / lobcorp 2.7 KB（均在上下文可接受范围）。

## 2. 真实验证（不是推断）

**隔离端到端**（`/tmp` 临时项目 + 临时 hub + 真 `pi --mode rpc`）：
`POST /v1/sessions {cwd,boot:true}` → 201 `boot:true`；`/proc/<pid>/environ` 含 `PI_HUB_BOOT=1`；
`snapshot()` 无 `boot` 键；`boot:"1"`/缺省 ⇒ `env` 无该变量。会话 history 第一条 user 消息即简报，
含 INBOX 原文与指针文件**前 2 行**（不含第 3 行）；INBOX 已 rename 到
`<state>/boot-consumed/<cwd>/2026-12-08T15-20-39-156Z-INBOX.md`；审计三行 `session-start` /
`boot-brief` / `wake-delivered kinds=["boot"]`。

**首次真实开机（2026-12-09 06:01，断电重启后）**：
```
journalctl -u pi-hub-boot.service:  BOOT ok cwd=…/Median prompt=none
                                    BOOT ok cwd=…/y700-elden prompt=none
                                    BOOT ok cwd=…/lobcorp-remake-rs prompt=none
                                    BOOT skip cwd=…/limbus-auto reason=too_many_live
state/auto/audit.log (2026-12-08T22:01:35–36Z = 本地 06:01):
  boot-brief cwd=…/Median  bytes=4590 pointers=[NEXT-ROUND.md]  inbox=none
  wake-delivered kinds=["boot"]
  boot-brief cwd=…/y700-elden bytes=4620 pointers=[NEXT.md,UPSTREAM.md] inbox=none
  boot-brief cwd=…/lobcorp-remake-rs bytes=2705 pointers=[STATUS.md] inbox=none
```
后续行为证明简报真被「消费」而不是发完就算：Median 会话在 06:02 自己起了 `bg-start`（Android 构建）
并在 06:02:22 `bg-done rc=0`；lobcorp 会话读完指针后判定四条候选全为 owner 门 ⇒ 自己 `auto_switch off`
（审计 `{"kind":"off","by":"agent", note:"R485 开工复核…"}`）。`limbus-auto` 因 4 个 live 会话占满
`MAX_LIVE=5` 的前位被 `too_many_live` 跳过（判定口径正常）。

## 3. 与方案的差异（都是复核后收窄）

1. 只在 `POST` 201 回显，`GET /v1/sessions` 与 `?live=1` 不再带 `boot`（会话行形状不变）。
2. journal 不加 `boot=1`（unit 名已限定集合；加了要同步 `boot.mjs` 契约注释 + `help-text` + 断言，收益 0）。
3. 消费顺序改为「认领优先」（`sendUserMessage` 返回 void ⇒「投递成功再删」不可实现）。
4. `consumed/` 落状态根、删掉 ledger；指针改为项目显式 `pointers` 文件（不解析 AGENTS.md / `TASKS §7`）。
5. 认领的 CAS 用「`existsSync` 为真但 `rename` ENOENT ⇒ 竞争输家」判定，测试用时钟回调精确模拟抢走。

## 4. 未提交说明（pi-hub）

`pi-hub` 工作区被**另一个 lane**（`~/pi-hub-suite` 会话，含 0.19.0 的 settings/web 改动）占着未提交：
`src/server.mjs`、`bin/pi-hub.mjs` 的 diff 里同时有对方 hunk，无法只提交我的那几段；对方已把我的
v0.18.0 段并进它的 `CHANGELOG.md`（并在 `package.json` 把版本推到 0.19.0）。因此 shutdown 前**没有**
在 pi-hub 提交，避免混入别人的半成品或撞 git index。由该 lane 收口时一并提交；我的改动**一行未丢**
（今天的开机日志即证据：hub 运行的是含 `boot` 位的代码，health 报 0.19.0）。
