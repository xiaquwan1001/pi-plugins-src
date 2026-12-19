# 交接全有/全无缺陷实证（handoff next marker + taskboard，2026-12-19）

> 来源：y700-elden 会话链事件（`a8ef49df` 12:55 收工写 next marker → K0/K1 已被后续会话做完 → 17:56 watcher 把过期 kickoff 注入新会话 `9542e870`）。
> 性质：按用户要求收集证据并转交插件层；只读写证，未改插件产品代码。
> 关联既有报告：`.pi/plans/handoff-interference-20261219/REPORT.md`（同链 N2 已记录过期 next marker 噪声；本文补「缺乏阶段检查点 / 全有或全无」的结构性根因与 taskboard 侧证据）。

## 0. 结论（先看数字）

- **全有或全无**：`next` marker 只有一句 `next` + `todo` + `human`，没有阶段/检查点字段；watcher 整份消费，既不核对「这项工作是否已被后续会话做完」，也不区分「上一位 AI 已走到哪一步、哪些已验/未验」。
- **实测滞后 5 小时**：marker 04:55:30Z 落盘；K0/K1 实际在 **05:31Z 前**已完成（`~/src/denial/linux-perpetua` 25 commits 时间 13:27–13:31 CST = 05:27–05:31Z，报告 `reports/denial-k1-port-20261219.md` 15:43 CST 落盘）；watcher 因 **167 次 `skip live-owner`** 一直不消费，直到 09:56:03Z 全部同 cwd 会话退出才一次性消费并拉起新会话，把 5 小时前的过期指令当「下一批」注入。
- **taskboard 也没有检查点**：`tasks` 表只有 `progress INTEGER` + 单条 `progress_note TEXT`；没有 checkpoints/stages 表或列。`taskboard brief`（交接 brief 的唯一任务板事实源）的 `active[]` 只回 `id/state/title/level/priority/acceptance`，**不包含 `progress`/`progress_note`/`attempt`/`last_error`/`result`/`evidence`** ⇒ 交接快照连「上一手停在哪、为什么停」都看不到。
- 两者叠加的结果：上一位 AI 若只做了半截或做错，下一位 AI 收到的要么是「一句过期 next 全文」，要么是 `taskboard total=… done=…` 计数，被迫自己翻会话历史重建语境。

## 1. 本次事故时间线（可复算）

| 时刻 UTC (CST) | 事件 | 证据 |
|---|---|---|
| 04:55:30.887Z (12:55) | `a8ef49df` 收工，`off` 带 `next=按 reports/denial-pr-prep-20261219.md 开始 K0+K1`（无 `todo`/`human`/检查点） | `~/.pi/agent/state/auto/audit.log` 13393–13394 `next-marker-write` |
| 04:58:59Z | 同一 sessionId 进程又启动；**05:03:19Z `off` 无 next，不清旧 marker** | `auto/audit.log` 13415/13439；`marker.ts:71-86`（`clearNextMarker` 只在成功 `on`/handoff 消费路径调用） |
| 05:25–05:31Z (13:25–13:31) | 后续会话 `4894d923` 等实际完成 K0/K1：`linux-perpetua` 分支 `elden-port` 25 commits（`232ef1ad5`，commit 时间 13:27–13:31 CST）；报告 `reports/denial-k1-port-20261219.md` 15:43 CST | `git -C ~/src/denial/linux-perpetua log --format='%h %ci %s'` |
| 04:56:44Z → 09:55:56Z | watcher 对该 sessionId marker 共 **168** 条审计：**167 条 `skip/live-owner`** + 1 条 handoff。原因：y700-elden cwd 一直有活会话（先 `a8ef49df`，后 `4894d923`/`fbc1d78d`/`7a07e711`/`b4322a6b`…）；判据只看同 cwd 有没有活 presence，与 marker sessionId / 任务是否完成无关 | `~/.pi/agent/state/auto/takeover/audit.log`；`handoff-watch:313` `presence_owner()`、`:521` `live-owner` |
| 09:56:03Z (17:56) | 同 cwd 最后两个会话 quit 后首次可消费：`pi-session-spawn` CLI 报 `missing` → 回退 hub `POST /v1/handoff` HTTP 201；marker 删除，claim 留盘 `takeover/bfe91ed6-a8ef49df-e8c2-4577-a735-373386b4a019.claim`（17:56:03） | takeover/audit.log 末条 `handoff via=hub-fallback`；claim `stat` |
| 09:56:04Z | 新会话 `9542e870-0687-4111-b808-ca491ffbcaa0` 启动，首条消息即过期 kickoff | `auto/audit.log` 14912 `session-start` |

## 2. 缺陷 A：handoff/next marker 没有阶段检查点（全有/全无）

### 2.1 数据形状只有一段文本，没有阶段/验证状态

- `~/.pi/agent/npm/node_modules/pi-auto-unattended/src/units/session/marker.ts:20-35` `NextMarker`：
  `version, at, pid, procStart, sessionId, cwd, next, todo, human` —— 全部自由文本，**无 stage/phase/checkpoint/evidence/verified 字段**。
- `marker.ts:56-68` `writeNextMarker`：`next` 非空才写；一份 marker 一个 cwd 一个文件（`nextMarkerPath(marker.cwd)` = `next/<sha8(cwd)>.json`）；无「上一轮做到哪」结构。
- `handoff-watch:491-500` `build_brief(m)`：只拼 `【pi:auto:takeover】{next}` + `Todo: {todo}` + `Human` + `原会话…收工于 {at}` —— 原样复述文本，不做任何事实核验。
- `handoff-watch:53,466` TTL = 24h，**只按写入时刻判新鲜度**；不检查「marker 写入后同 cwd 是否已有新 commit/新会话/任务完成」。

### 2.2 过期/已完成不失效，且消费时机被 live-owner 推成「集体静默后兑现」

- 本次 marker 写于 04:55，工作 05:31 已完成，但 marker 活到 09:56（5h25m）仍被认作有效（TTL 24h）。
- `live-owner` 判据（`handoff-watch:313-326, 521`）：同 cwd 任何活 presence 会话都跳过；167 次跳过期间该 cwd 的工作大量推进（K0/K1/Step2 r135–r139/phosh-mobian…），watcher 对此零感知。
- 一旦同 cwd 会话清空（09:55:54/09:56:01 quit），marker 立刻被消费并发新会话（09:56:04 启动），**过期内容与当前已完成状态完全脱节**。
- 另外：原会话 05:03 `off`（无 next）没有清掉 04:55 的旧同 cwd marker；`marker.ts:71-86` 只在成功 `on`/handoff 消费时清，裸 `off` 不清 ⇒ 同一 cwd 新一轮收工消息会与旧 marker 并存/覆盖边界不清。

### 2.3 交接 brief 的「状态」是互相矛盾的两张皮

- `pi-agent-handoff/src/brief-compose.ts:99-138` `closingSection()` 自动附 taskboard 快照 + 未收尾项：
  - `:113-118` 把 next marker 的 `next+todo+human` 全文贴进任务板快照；
  - `:138` 又贴一次 `next marker 仍挂着…（watcher 可能再开一个会话；确认它不是重复接手）`；
  - `:128-129` 只看 `input.acceptance` 参数判「未显式给出 acceptance」，不识别手写 brief 正文验收（同链前报 N3）。
- 本次相关取证：`handoff-interference-20261219/REPORT.md` §2 N2 实测 brief 自动尾部同时出现「next marker 全文」+「watcher 可能再开一个会话」，而 taskboard 行是 `total=1 done=1 ready=0`、brief 正文已写 K0/K1 完成 ⇒ 新会话被迫裁决矛盾。

## 3. 缺陷 B：taskboard 缺阶段/检查点模型，`brief` 不暴露进度事实

### 3.1 schema：只有百分比 + 单条文本 note

- `~/.pi/agent/npm/node_modules/pi-taskboard/src/db.mjs:11-46` `tasks`：`progress INTEGER DEFAULT 0`、`progress_note TEXT`（单个字符串）、`state`（`new/todo/reserved/doing/blocked/done/failed/cancelled`，见 `src/core/state.mjs:10-11`）；终态才有 `result_summary/result_json/last_error/needs`。**无 checkpoints/stages/step 列表表或列**。
- `src/core/tasks-write.mjs:384-414` `progressInner`：只接受 `percent` + `note`（`note` ≤1000 字符），覆盖式写 `progress_note`，每次追加一条 `events` 行 `detail={percent,note}`；没有结构化「阶段 id/状态/证据/操作者」。
- 完成门（`tasks-write.mjs:445-479`）：`done --gate pass` 要求 `acceptance` + `--evidence` + `--summary`，对**中途交接**没有任何对应要求；`blocked` 只有自由文本 `needs`。

### 3.2 `taskboard brief`（交接快照 JSON）过滤掉了所有进度/失败信息

- `src/core/board.mjs:97-170` `brief()`：
  - 顶层 `line` = `total=… counts ready=… overdue=… stale=… blocked=… archived=…`（只有计数）；
  - `active[]`（`:152-166`）只映射 `{id,state,title,level,priority,acceptance}` — **不含 `progress`、`progress_note`、`attempt`、`last_error`、`needs`、`result_summary`、`evidence`**。
- `progress_note` 只在 `show` 的文本里打印（`src/core/format.mjs:57`），`list`/`brief`/交接 brief 都读不到。
- `pi-agent-handoff/src/brief-compose.ts:56-75` 只消费该 brief 的 `line/active/unaccepted/nextMarker` ⇒ 交接 brief 里任务板部分永远只有「计数 + 标题 + 验收」，没有「做到哪/卡在哪/验了什么」。

### 3.3 本次现场读数

- 交接时 `taskboard brief --cwd ~/y700-elden` 快照为 `total=1 done=1 ready=0`（实际该批 K0/K1 只在 `reports/` 与 `~/src/denial/linux-perpetua` 反映，板上无阶段记录；`next marker` 也不关联任何 task id/attempt）。
- `taskboard` 的 `created_by`/`session_id` 只记录创建者/租约归属，不记录「继承自哪个阶段的哪个会话、已核验到哪一检查点」。

## 4. 根因归纳（给插件层的修改面）

1. **交接单位是「一句 next 文本」而不是「可核验的检查点集合」**：`NextMarker` 无结构化 stage/checkpoint/evidence；`build_brief` 无验证；「做完/没做完/做错了」全靠下一任 AI 自己读历史猜。
2. **消费侧无「是否仍成立」闸**：TTL 24h + 同 cwd live-owner 轮询，导致过期 marker 延迟兑现；不比较 marker.at 之后同 cwd 的 commit/任务状态变化，也不在 `off`（无 next）时清旧 marker。
3. **taskboard 不承载阶段状态**：无 checkpoints 表/列；`progress`/`progress_note` 是覆盖式自由文本且不进 `brief`；`done` 才要证据，中途交接零要求 ⇒ 任务板无法作为交接真源。
4. **两套事实源互不引用**：next marker 不关联 task id/attempt/stage，taskboard brief 不读 `progress_note`/events；`closingSection` 只逐字重复 marker 文本并自相矛盾。

## 5. 建议（最小可用路径，不指定实现细节）

- **marker v2（向后兼容）**：增加结构化 `checkpoints: [{id, title, status: pending|doing|done|failed|unverified, evidence, commit, verifiedBy, at}]`、`taskId/attempt`、`stage`；`next/todo/human` 保留兼容。写入时只写「本会话确实完成且给出证据」的 checkpoint；未完成的显式标 `unverified`/`doing`，禁止默认全量宣称。
- **消费前核验闸**：watcher/`pi-auto` 消费 marker 前检查 ① `marker.at` 后同 cwd 是否有更新 commit 或同 task 状态变化（已 done 则标记 consumed 不 spawn，或只注「历史 marker 需核验」）；② `checkpoints` 是否带 evidence/在盘可核；③ `off` 无 next 时清同 cwd 旧 marker（或带代际号，旧代不消费）。
- **brief 合成**：不要两次全文粘贴 next marker；已消费/已完成的 marker 降级为「历史（时间/来源）」；把 checkpoint 列表（未验证项优先）作为简短摘要进 brief；taskboard snapshot 暴露 `progress_note`/stage/blocked `needs`/`last_error` 摘要。
- **taskboard 阶段面**：新增 checkpoints（或阶段）表/列与 `progress --checkpoint`/`checkpoint add|update`（或等价最简动词），`brief` 的 `active[]` 带 `progress/progress_note/attempt/blocker/checkpoints` 计数与未验项；交接 brief 只采信这些字段而不是整段 next 文本。
- **跨插件契约**：`session_handoff`/`auto_switch off --next` 传入 task id/attempt + checkpoint 摘要；消费方 `handoff-watch` 不再把 `next` 当权威全文直接 kickoff，而是生成「核验清单」交给下一会话先核验。

## 6. 复算命令

```bash
# 1) marker 写入与后续同 session 续跑/收工
grep -a -n 'a8ef49df\|next-marker-write' ~/.pi/agent/state/auto/audit.log | sed -n '1,12p'
# 2) watcher 168 条（167 live-owner + 1 handoff）
python3 - <<'PY'
import json
rows=[json.loads(l) for l in open('/home/xuqianhui/.pi/agent/state/auto/takeover/audit.log',errors='replace') if l.startswith('{')]
rows=[r for r in rows if r.get('cwd')=='/home/xuqianhui/y700-elden' and r.get('sessionId')=='a8ef49df-e8c2-4577-a735-373386b4a019']
print(len(rows), rows[0]['ts'], rows[-1]['ts'], sum(1 for r in rows if r.get('reason')=='live-owner'))
PY
# 3) K0/K1 已完成时间 vs marker 时刻
git -C ~/src/denial/linux-perpetua log --format='%h %ci %s' -3 elden-port
# 4) schema / brief 代码锚点
sed -n '11,46p' ~/.pi/agent/npm/node_modules/pi-taskboard/src/db.mjs
sed -n '152,166p' ~/.pi/agent/npm/node_modules/pi-taskboard/src/core/board.mjs
sed -n '20,35p' ~/.pi/agent/npm/node_modules/pi-auto-unattended/src/units/session/marker.ts
sed -n '491,500p' ~/.pi/agent/bin/handoff-watch
```
