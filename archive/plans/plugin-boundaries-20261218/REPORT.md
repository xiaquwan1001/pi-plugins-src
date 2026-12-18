# REPORT —— 插件协作关系 / 边界 / 职责理顺（2026-12-18，B1–B3 落地）

> 依据：本目录 `PLAN.md` §3.1/§3.2/§3.2-附/§5 + `docs/ownership.md` §5；父会话已按规则 33 采用 PLAN 推荐裁定。
> 工作仓：`/home/xuqianhui/pi-plugins`（基线 HEAD `607bae7`；本批改动本地 commit，未 push）。

## 1. 结论

- **B1 已落地**：`pi-peer-agent` 复用空闲会话判据对齐 taskboard 严格口径；复用投递补 `--session-id` 与幂等 `--id`；阳/阴用例补齐。
- **B2 已落地**：`contract-check` 新增 **C33**（C1–C33 连续），对拍 `pi-agent-handoff/src/providers/hub.ts` 与
  `pi-peer-agent/src/transports/hub.mjs` 两个 hub resolver 的行为（12 组 env/夹具），并核对 `minBriefChars/maxBriefBytes` 常量 40/32768。
- **B3 已落地**：`docs/ownership.md` 全表 `path:line` 对齐当前代码、§5 去掉内部计划路径引用并写明已裁定/已机检；
  并修复 `pi-taskboard/test/features.test.mjs` 的 dueAt 时间炸弹（父会话授权，原意不变）。
- public-snapshot 门由红转绿：快照用 `git archive HEAD` 导出，需本批改动进 HEAD（已本地 commit）后 `block=0`。

## 2. 改动清单

### B1 `pi-peer-agent`

| 文件 | 改动 |
|---|---|
| `pi-peer-agent/src/state.mjs:281 pickReusablePeer` | 唯一判据对齐 taskboard：`busy === false` 严格空闲（缺失/`undefined` 不算）+ 排除子代理 run 归档（`isSubagentRunSessionFile`）+ 同 cwd realpath（`opts.cwd`）+ 排除 `self:true` 与无效 pid + 可选 `excludeSessionIds` |
| `pi-peer-agent/src/state.mjs:305 reuseDeliveryId` | 新增幂等键构造：`peer-agent:reuse:<sid:…|pid:…>:<sha256(brief) 前16>`（同目标同正文同键；目标写进键避免不同收件人共用） |
| `pi-peer-agent/src/state.mjs:322 deliverViaMailboxSend` | 有 `sessionId` 走 `mailbox-send --session-id <sid>`（无则回退 `--pid`；身份选择器互斥，不能同传），并恒带 `--id <幂等键>` |
| `pi-peer-agent/src/spawn-api.mjs:169` | `pickReusablePeer(peers, { cwd: cwdReal, excludeSessionIds })` 传入 realpath 与已排除 session 集 |
| `pi-peer-agent/test/reuse.test.mjs:40` | 既有 A7 断言改为 `--session-id` + `--id` 且无 `--pid` |
| `pi-peer-agent/test/reuse.test.mjs:97` | 阳性 `busy===false` 必中（含同 cwd realpath 别名）；阴性 `busy:true`/`undefined`/缺失/子代理归档/异 cwd/`self:true`/无效 pid/已排除 sid 必不中 |
| `pi-peer-agent/test/reuse.test.mjs:127` | spawn 级对拍：异名同 realpath 命中复用；`busy` 缺失与子代理归档走正常建会话路径 |
| `pi-peer-agent/test/reuse.test.mjs:178` | `deliverViaMailboxSend` 无 sessionId 回退 `--pid`；同目标同正文重试幂等 id 稳定、正文变化换 id |

### B2 `pi-mailbox/bin/contract-check.mjs`

| 位置 | 改动 |
|---|---|
| 顶部登记注释 `:45` | 登记 C33（编号顺延、C1–C33 连续） |
| `:1472-1655 checkHubEndpointResolvers` | 新增 C33：同一组 `PI_HUB_CONFIG_DIR` 夹具/ env 喂两个 resolver，输出 `{url, token, tokenSource}` 必须一致且等于手写期望；覆盖 12 组：默认回环 6768、`listen.json` host/port、`0.0.0.0`/`::` 归一回环、IPv6 加括号、缺 host、空 listen、`PI_HUB_URL` 优先并去尾斜杠、`PI_HUB_TOKEN` 优先、空白 `PI_HUB_TOKEN` 按未设（attach 回退主 token 文件）、无 token、非法端口无端点 |
| 同函数尾部 | 常量对拍：`HUB_MIN_BRIEF_CHARS=40`、handoff `readConfig().minBriefChars=40`、peer-agent `thresholds({}).maxKickoffBytes=32768`、handoff `MAX_BRIEF_BYTES=32768`（对齐 hub capability 40/32768） |
| `:1673` | 注册 `["C33", checkHubEndpointResolvers]` |

说明：C33 只读 import TS/MJS 模块 + 临时目录夹具、不联网；夹具端口通过变量拼接，避免把本机回环端口/私网 IP 字面量写进公开面（prepublish-scan `block=0`）。

### B3 文档

| 文件 | 改动 |
|---|---|
| `docs/ownership.md` | ① 对齐全表 `path:line`：事件表（handoff `:440/:475/:470/:463`、context-meter `:120/:124`、mailbox `:345/:409/:402`）、工具/命令表（context-meter `:89/:110`、handoff `:156/:232`、taskboard board `:376`、mailbox `:412`）、§4 provider 注册 `:131`/注销 `:285`；② §5 去掉 `.pi/plans/...` 内部计划路径引用，改为「行为对拍由 contract-check C33 机检」；③ §5 复用判据段由「待裁定」改为「已裁定落地」并更新 `state.mjs:281/:305/:322` 与 `mailbox.mjs:187/:216` 锚点；④ 长度口径补 `hub.mjs:47` 与 handoff 默认 40 |
| `.pi/plans/plugin-boundaries-20261218/LANE.md` | lane 执行记录（本文件同目录） |
| `pi-taskboard/test/features.test.mjs:56` | 父会话授权修时间炸弹：timeliness 用例夹具日期由 2026-12-17/18/19/20 改用明确未来 2030-01-01/02/03/04，保持 `overdue/stale`/`due`/`stale`/renew 全部原断言不变（不放松判据） |

## 3. 验证记录

| 命令 | 结果 |
|---|---|
| `cd pi-peer-agent && npm test` | PASS：tests 59 / pass 59 / fail 0 |
| `node pi-mailbox/bin/contract-check.mjs` | PASS：SUMMARY pass=33 fail=0（含 C33） |
| `bash tools/verify.sh` | PASS：11 腿全过（contract pass=33 fail=0；prepublish-scan block=0 advisory=136） |
| `cd pi-taskboard && npm test` | PASS：tests 66 / pass 66 / fail 0 |
| `rm -rf /tmp/r16-snap && bash scripts/export-public-snapshot.sh /tmp/r16-snap` | PASS：`SUMMARY scan-dir files=401 block=1 advisory=71 => FAIL` 已消除 → `block=0 advisory=71 => ok` / `OK：快照干净（5.3M，401 文件）`（本地 commit 后） |
| `bash ~/pi-hub/.pi/plans/dispatch-r16/gate.sh --lane plug-bound` | PASS：退出码 0，`SUMMARY pass=6 fail=0 skip=0 lane=plug-bound`（bounds / contract-check / verify / peer-agent-tests / taskboard-tests / public-snapshot 全 PASS） |

## 4. 残余风险 / 备注

- `pi-taskboard/test/features.test.mjs` 初次 gate 运行曾失败于 `created.task.overdue`（`true !== false`），疑似真实日期跨过 2026-12-18 暴露夹具与真实时钟耦合；按父会话授权改为明确未来日期并连着两次实测 66/66 通过。该失败与 B1–B3 改动无依赖关系。
- `tools/verify.sh` 的标签仍写 `contract（跨仓契约 C1-C32）`（未在本 lane 允许边界内改标签；实际跑 C1–C33）。
- 未改其它包产品码；未 push；未发布 npm；未重启生产 hub。

## 5. 独立复核 P2 收口（2026-12-18，父会话）

- 复核报告：`/home/xuqianhui/pi-hub/.pi/plans/dispatch-r16/REVIEW-plug-bound.md`（PASS-WITH-NOTES，0 P0 / 0 P1 / 4 P2）。
- P2-1 已修：`pickReusablePeer` 补齐排除自动化托管会话（`boot === true` / `bootSession` 非空），与 taskboard `reusableSessionFor`（commit `a3cf569` 新增）真正同口径；`reuse.test.mjs` 增 2 条阴性断言。
- P2-2 归属登记：`a3cf569 fix(taskboard): pump 复用目标排除已派发/调度会话与 boot 自动化会话`（2026-12-18 09:55，追加到本批范围提交，含 `pi-taskboard/src/{core,mailbox,pump}.mjs` + 测试 + 文档）；目的即是为 B1「同口径」提供 taskboard 侧支撑，非越界修改。
- P2-3 已修：`docs/ownership.md` 三处锚点对齐实际行号（`mailbox.mjs:190/:221`、`pump.mjs:186`）并同步本批新增行偏移（`state.mjs:282/:308/:325`）。
