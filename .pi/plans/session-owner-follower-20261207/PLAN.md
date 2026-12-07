# PLAN: 会话「一个写者 + 多个只读跟随者」（认领制，减少并发分叉）

> 状态（2026-12-07 晚）：**A lane 已落地（pi-session-integrity 0.5.0，34/34 测试 + 真 pi 实测）**；
> **B lane 已完成并独立验收（pi-hub `1532b59` / 0.14.0：impl + attach + 真机 verify 全 PASS，`gate --lane all` FAILS=0，P1-1 已修）**；
> **C lane 调研完成 → 改口径**（见 `evidence/UPSTREAM-RESEARCH.md`：上游零维护者回应，最可能收口的是「打开前可取消事件」而不是只读 attach）。
> 证据见 [`evidence/RESULTS.md`](./evidence/RESULTS.md)（全部可重跑）；选举原型见 [`prototype/`](./prototype/)（7/7 过）。
> 立论与数字重跑：`bash .pi/plans/session-owner-follower-20261207/gate.sh`。

## 0. 问题与决策（2026-12-07）

- 触发场景：桌面 pi 开着某会话，手机经 **pi-hub** 远程进来。hub 每个会话起一个
  `pi --mode rpc --session <file>`（`pi-hub/src/pi-session.mjs`）⇒ **手机就是标准第二写者**；
  `pi-session-integrity` 会告警，但**拦不住任何写**（它没有 `input` 钩子，也不接管输入）。
- 目标：**同一份会话文件始终只有一个 writer**；后来者只能「读 + 注入一句话」，不再追加；
  减少并发造成的意外分叉（让位 fork 反而制造分叉，方向相反）。
- 硬约束（实测，见 evidence）：**pi 扩展没有持久化否决点** ——
  `ExtensionContext.sessionManager` 类型就是 `ReadonlySessionManager`
  （`pi-coding-agent/dist/core/extensions/types.d.ts:248`），且**光 attach 就写一条元数据**（E2）。
  ⇒ L1「普通 pi 进程尽力只读」**不许对外宣称只读**；硬保证只能靠「跟随者不是 pi 写进程」或上游加只读 attach。

## 1. 现查事实（判据锚点，gate 会复核）

| # | 事实 | 位置 |
|---|---|---|
| F1 | 会话文件无锁；追加 = `appendFileSync`；全量重写只有空文件初始化/版本迁移/fork 新文件 | `session-manager.ts:1199 / 1136 / 341` |
| F2 | leaf = **文件里最后一条**（不校验 parent），所以交错后可见主线 = 最后落盘者 | `session-manager.ts:1123` |
| F3 | `CURRENT_SESSION_VERSION = 3`；`_rewriteFile` 只在版本迁移等路径触发（老文件才会被覆盖） | `session-manager.ts:41` |
| F4 | 启动即 `setThinkingLevel(...)`，有变化就追加 `thinking_level_change`；换模型追加 `model_change` | `main.ts:938`、`session-manager.ts:880/892` |
| F5 | 扩展侧无持久化否决点（ReadonlySessionManager + 无 attach 只读模式；`--tools read,…` 只读的是工具） | `types.d.ts:248`、`pi --help` |
| F6 | hub 的锁命名空间 `session-locks/` 已无人写（`pi-hub doctor` = `session lock: fallback / plugin=null`） | E5 |
| F7 | 「注入」通道已存在且在用：pi-mailbox `sendUserMessage(deliverAs:"steer")` | `pi-mailbox/`、`pi-auto/` |

## 2. Lane 表

| lane | 边界（文件互斥） | 交付 | gate | 依赖 | 资源槽 |
|---|---|---|---|---|---|
| **A** 认领 + follower 语义 ✅ 已落地 0.5.0 | `pi-session-integrity/{core.mjs,extensions/,test/,README.md,CHANGELOG.md}` | ① owner 指针（`session-integrity/owners/<key>.owner.json`，`wx` 创建 + pid/starttime + 心跳 TTL）② `claim.mode:"owner"\|"follower"`，`detectConflicts` 只把 owner 与 `/proc` 写 fd 当硬信号 ③ `session_before_switch` 仍拒切「活写者」④ 告警文案改「对方在写：跟随 / 显式 fork」⑤ `bin` 加 `owner` 子命令（给 hub 与离线排障） | `npm test -w pi-session-integrity` + 新增选举/接管/误报用例 + 真 pi e2e + `gate.sh --lane A` | 无（独立可发 0.5.0） | 无（纯 Node，秒级） |
| **B** hub attach 模式 ✅ 已交付（`~/pi-hub-suite/pi-hub/.pi/plans/owner-attach/REPORT.md` + `DEVICE-VERIFY.md`） | `~/pi-hub-suite/pi-hub/{src/pi-session.mjs,src/session-lock.mjs,src/pi-args.mjs,test/}` | 目标会话有**活 owner 且不是本 hub 自己的子进程**时不起 writer 子进程：① 转录 tail 会话文件（完整消息粒度）② 输入 `mailbox-send` 给 owner pid（steer）③ UI/接口明示「已转给桌面 pid X」④ owner 死后允许接管或显式 fork（原生 `/clone` 或 `forkSessionWithReplay` 重放） | `node test/smoke.mjs` + `test/lock-per-turn.mjs` + 真机一轮（桌面写、手机看到、手机输入进桌面上下文） | A 的 owner 指针协议（B 只读 claim 面，不 import 插件代码） | 无 |
| **C** 上游跟进 ✅ 已投两条评论（`#12266` / `#8300`，含复现与结构证据）；**不改口径不提 PR**（等 `lgtm`） | `~/work/pi-upstream`（只做 patch 草案，不提交） | `pi --attach <session>`：载入 entries、`persist=false`、输入交给扩展/RPC 转发；`_rewriteFile` 改 temp+rename 让读者可 reopen | 草案 patch + 影响面清单；**不阻塞 A/B** | 用户裁定是否发上游 | 无 |

推荐顺序 **A → B**（C 单独立项）。B 才是把「手机=第二写者」彻底消掉的那一刀；A 是它的前提与通用语义。

## 3. 不做什么（免得日后扯皮）

- A lane **不接管输入**：`pi-session-integrity` 继续「只检测/告警/拒切」，不新增 `input` 钩子。
- **不复活 `pi-session-follow` 的浮层**：TUI 跟随不在本批；B 的跟随者由 hub 自绘（手机 UI 本来就是自绘）。
- **不重启 hub 服务**（B 落地后需 `systemctl --user restart pi-hub`，登记为人工步骤）。
- 不把 follower 变成「几乎只读」然后文案上偷换成只读（E2/F5）。

## 4. 验收（B lane 的真机判据）

1. 桌面 `pi` 打开会话 S 并跑完一轮 ⇒ `session-integrity/owners/<key>.owner.json` 的 pid = 桌面 pi。
2. 手机打开 S：hub 日志显示 `attach mode`，**没有起 pi 子进程**（`pgrep -fa 'pi --mode rpc.*S'` 只有桌面那条）。
3. 手机发一句 ⇒ 桌面 TUI 里以 steer 出现并执行；之后 `stat -c %s S` 的增长**只来自桌面进程**（`/proc/<pid>/fd` 或 claim 心跳可证）。
4. 桌面退出 ⇒ owner 指针失效 ⇒ 手机再发才允许接管/显式 fork（并明确提示「主线交接」）。
5. 反向：桌面又 `/resume` 同一个已被手机接管的会话 ⇒ 走 A 的 `session_before_switch` 拒切（不成为第二写者）。

## 4b. gate 自测（阴性对照，2026-12-07 已跑）

```bash
# 探针路径不存在 ⇒ 必须 SKIP（诚实），不许当 PASS
PI_UPSTREAM_SRC=/tmp/nope bash .pi/plans/session-owner-follower-20261207/gate.sh --fast
#   SKIP F1/F2/F3 upstream-src   PASS=7 FAIL=0 SKIP=4
# 篡改上游：CURRENT_SESSION_VERSION=4、_rewriteFile 改 append ⇒ F3/F1b 必须红
PI_UPSTREAM_SRC=/tmp/fake-up bash .pi/plans/session-owner-follower-20261207/gate.sh --fast
#   FAIL F3 session-version-3   FAIL F1b rewrite-truncates
```

正常态：`bash .pi/plans/session-owner-follower-20261207/gate.sh` → PASS=14 FAIL=0 SKIP=0。

## 5. 裁定记录（2026-12-07，用户）

- **D1 = A+B**：A 本批落地；B 通过 mailbox 派给 `pi-hub-suite` 的 agent（`LANE-B.md`）。
- **D2 = 交给 B lane 的 agent 在 hub 侧定口径**（attach 模式的只读边界写进 hub 的 README/接口）。
- **D3 = 先查上游 issue/PR 再决定**：已完成，见 `evidence/UPSTREAM-RESEARCH.md` 的判读 1–5；
  2026-12-07 已按「增量发言、不开新 issue」投递两条评论（链接与回检命令见同文件 §7）。

## 5a. B lane 验收（2026-12-07 晚，本机代理跑对方 gate）

```
$ bash ~/pi-hub-suite/pi-hub/.pi/plans/owner-attach/gate.sh --lane all
PASS I1..I5 / T(owner-attach,lock-per-turn,smoke,syntax,README) / V1 验收报告锚点 / V2 证据 14 个
[lane=all FAILS=0 SKIPS=0]
```

真机读数（对方 `DEVICE-VERIFY.md`，一次性 hub 实例 `127.0.0.1:6791`，未重启现有服务）：
attach 判定 → 不 spawn → `POST /prompt` **202** + `inbox/<ownerPid>/*.json`(`deliverAs:steer`, 0600)
→ 桌面 pi 真消费（`delivered.log`）→ jsonl `45188 → 46096 B` + 尾行 assistant → SSE
`assistant_start → assistant_message → turn_end → settled`（无 token 增量）→ `kill -TERM` 外部 pi 后
**1 s** 指针消失 → 之后 prompt 走 spawn 接管（`200 started`，新 writer 落盘）。

收单（2026-12-07 22:4x，commit `1532b59`，我独立重跑，不看自报）：

```
gate --lane all            FAILS=0 SKIPS=0
node test/owner-attach.mjs OWNER-ATTACH: OK (30 passed)   # 含 P1-1 新用例 + 坏样本自证
node test/smoke.mjs        SMOKE: OK
node test/lock-per-turn.mjs 5 pass, 0 fail
hub 服务未重启              MainPID 1579286 / ActiveEnterTimestamp 21:15:58（早于本批）
提交面                     14 files，只有本 lane 的 src/test/docs + .pi/plans/owner-attach/
```

三条遗留的处置：

- **P1-1（真缺口）已修**：`entry=null` 时 `findSessionFileById()` 先扫 `owners/*.owner.json` 的 `sessionFile`、再扫
  sessions 目录；`resolveTarget` 与 `POST /v1/sessions` 都走这个兜底。新单测「0 消息 + 活 owner ⇒ attached 不 spawn」
  通过，且带「不存在的 id 必须返回 null（不许凭猜 attach）」的反向断言。
- **P1-2 已改口径**：hub 侧 README/PLAN/gate 删掉 `pgrep -fa 'pi --mode rpc…'`，统一 `presence(sessionId)` +
  `readlink /proc/<pid>/cwd` 并注明 argv 改写；本仓同步（`LANE-B.md`、`RESULTS E7`、gate `F7a/F7b`）。
- **Q4 是我方文档错误**（`PI_HUB_LISTEN` → `PI_HUB_HOST`），不改代码。

剩余人工门（不属本批）：`systemctl --user restart pi-hub` 才会让**现网 `:6768`** 用上 0.14.0。
小瑕疵（对方仓，未改）：`REPORT.md` 首段仍写「29 断言」，实际 30（gate/单测读数为准）。

## 5b. A lane 实测（本机，2026-12-07）

```
# 第一个实例（真 pi --mode rpc --session <f>）
pi-session-integrity owner <f> --json
{"owner":{"pid":2173109,"alive":true,…},"writers":[{"pid":2173109,"mode":"session"}],"followers":[]}
# 第二个实例（同一份文件）
主人：pid 2173109（活，心跳 4s 前）  写者 claim：pid 2173109  跟随者：pid 2178358
# 第二个实例自己的提示（extension_ui_request）
跟随者登记：这份会话的主人是指标 pid 2173109…本插件只登记、**不拦输入** —— 你在这里发的消息仍会写进同一个文件并与主人分叉。
```
测试：`node --test pi-session-integrity/test/*.test.mjs` → **34 pass / 0 fail**（新增 8 项 owner 面）；
gate：**PASS=17 FAIL=0 SKIP=0**。

## 6. 后续（不在本批）

- writer 标记：会话条目里带 `custom` 记录 pid（`appendEntry`），把「并发分叉」变成可归因的机检项
  （现在 E4 的 48 例只能算指纹）。
- owner 的 `live/<key>.json`（回合阶段/最后 entry id）供跟随方渲染「正在生成」，补 jsonl 只有完整消息的缺口。
