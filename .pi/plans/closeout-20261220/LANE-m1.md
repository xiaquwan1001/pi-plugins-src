# LANE-m1 — D1/P1-1/P2 裁定写入设计文档 + hub 重启通知

**lane**：m1（worker）｜**日期**：2026-12-20｜**基线**：pi-plugins HEAD `514230c`（工作树有 m2/m3/m4 并行 lane 改动，非本 lane）
**裁定来源**：用户 2026-12-20 对 wake-mechanism-r1 复核意见（`evidence/reviewer-report.md`）的裁定；closeout `PLAN.md`

## 1. 改动清单（只动授权写面；无产品代码/无 commit/tag/push/无重启/无生产状态）

### 1.1 D1：未知 id 双保险统一为 `POST /v1/sessions` additive `resumeOnly:true`

- `.pi/plans/wake-mechanism-r1/PLUGIN-WAKE-DESIGN.md`
  - §1 硬边界、§3 策略归属、§5.3 防凭空造会话、§7 hub 契约块、§10 Q1：统一为 `POST /v1/sessions {id,cwd,resumeOnly:true}`；未知 id 回 `404 unknown_session` 不新建；**不新增** `/v1/sessions/:id/wake` 端点。
  - 明确 Q3「不新增端点」边界说明：`resumeOnly` 是现有端点上的 **additive 可选字段**，不传的旧客户端行为/错误体不变（不破旧客户端），属字段级扩展而非新端点。
- `.pi/plans/wake-mechanism-r1/HUB-WAKE-AGREEMENT.md`
  - §1 摘要第 3 条、§2 职责表（目标范围/预检/执行唤醒/幂等/退避/审计）、§3.1 请求体、§3.2 整节重写、§4.1 A2、§4.2 P2 行、§5 Q1/Q2/Q8/Q11、§6 Q1/Q8/Q3：全部改为 `resumeOnly:true` additive 形状；清理旧「新端点/wake 端点/wake:true」推荐表述（`grep -c "推荐新端点"` = **0**）。
  - §3.1 增加 `resumeOnly` 字段与 boot-brief 沉默句。

### 1.2 P1-1：A §9 Phase 1 三项硬化并入 B §4.2 P1 验收/阴控 + `truncated` 口径写死

- `.pi/plans/wake-mechanism-r1/HUB-WAKE-AGREEMENT.md`
  - §3.3 预检步骤 2：cwd 白名单判定与 POST cwd 以 **hub 行 cwd 为真源**，不一致 ⇒ `cwd_mismatch` 硬拒。
  - §3.3 步骤 4：加 `no-drain-progress` / `spawn-hour-cap`。
  - §3.3 步骤 6：pump/cli 暴露并 `await` `wake` 汇总。
  - §4.2 P1 行：三项硬化（hub 行 cwd 真源 + `cwd_mismatch`、`no-drain-progress`、pump/cli 暴露并 `await` `wake` 汇总）并入正控验收与阴控必红清单；并加入 `truncated:true` 阴控与 `spawn-hour-cap`。
  - §3.3 步骤 5 + `PLUGIN-WAKE-DESIGN.md` §5 3b：**`truncated:true` 处理口径写死为「保守硬拒」**——`GET /v1/sessions?limit=1000` 返回 `truncated:true` 且目标不在窗口时，直接硬拒（归入既有 `unknown`，审计 detail 标 `truncated:true`），**0 POST、不翻页**。理由：limit 1000 远高于现网会话量（liveLimit 30），为未触发边界引入翻页/缓存复杂度不划算；宁可少唤醒一次也不得误 POST。测试断言：构造 `truncated:true` 且目标不在窗口 fixture ⇒ 0 次 POST + `pump.wake_rejected` reason=`unknown`(detail.truncated=true)。
- `.pi/plans/wake-mechanism-r1/PLUGIN-WAKE-DESIGN.md`
  - §5 新增 3b（同上口径）；§9 Phase 1 改动/正控/阴控同步三项硬化与 `truncated:true`/`spawn-hour-cap`。

### 1.3 P2（逻辑简单化）

- 拒绝原因词表补 `spawn-hour-cap`：`PLUGIN-WAKE-DESIGN.md` §3 准入硬拒第 10 条与 §9 Phase 1 阴控；`HUB-WAKE-AGREEMENT.md` §2 幂等/退避行、§3.1 限流行、§3.3 步骤 4。
- resume 场景 boot-brief 沉默：`HUB-WAKE-AGREEMENT.md` §3.1 新增「resume 场景 boot-brief 保持沉默；永不把 boot 内容（`.pi/boot/INBOX.md` 等）当唤醒负载」；§3.2 boot 语义同步。
- 时间敏感读数标注采样时刻/不当绝对结论：
  - `.pi/plans/wake-mechanism-r1/evidence/plugin-wake-audit.md`：presence 22 个读数标 **采样时刻 2026-12-20 约 07:2x UTC**、快照会漂移（reviewer 复测 12 个）、不当绝对结论；§5 命令注释同步。
  - `.pi/plans/wake-mechanism-r1/evidence/hub-wake-audit.md`：§4 顶部加「时间敏感读数说明」；`liveSessions:8→7`、`liveByLiveness` 标注采样快照（reviewer 复测 6 / `{active:5,parked:1,inactive:0}`）、不当绝对结论，静态事实（0.69.0 哈希错位/缺字段/opt-in 未开/空目录）与采样时刻无关。
- 清理 a1/b1 leg 脚本重复路径/重复 regex（无害但修掉，断言逻辑不变）：
  - `.pi/plans/wake-mechanism-r1/legs/a1-design.sh`：`entries-covered` 去掉重复的 audit 路径参数；`protocol-keywords` 的 `resume|resume` 去重为 `resume`。
  - `.pi/plans/wake-mechanism-r1/legs/b1-agreement.sh`：`anchors` 去掉重复的同一 grep 分支。

### 1.4 hub 侧通知（新建，仅此一文件）

- `/home/xuqianhui/pi-hub/.pi/plans/keepalive-impl-r1/NOTICE-wake-restart.md`（新建，1384 bytes）：告知 hub 侧——等 plugin↔hub 唤醒协同机制彻底完成后，由 hub 侧执行 update 脚本（`pi-hub update`，含默认 `--resume` 行为；update 会自动拉起中断的会话）；**plugin 侧本轮不重启 hub**；并记录 D1 裁定与设计文档路径。未改 hub 任何代码/配置/状态。

### 1.5 经主管批准的 gate 腿环境传递缺陷修复（不改任何断言逻辑）

- 实测发现 `.pi/plans/closeout-20261220/legs/m1-docs.sh` 的 `D=".pi/plans/wake-mechanism-r1"` 未 `export`，而 `ck(){ bash -c "$2"; }` 在子 shell 展开 `$D` 为空，导致所有文档断言查 `/PLUGIN-WAKE-DESIGN.md` 必 FAIL；m5/m6 腿同模板同缺陷。经 `contact_supervisor` 裁定批准后，仅将三处 `D=` 改为 `export D=`（`legs/m1-docs.sh`、`legs/m5-design.sh`、`legs/m6-drill.sh`），**断言语句/阈值/逻辑零改动**。

## 2. 实测命令与读数

| 命令 | 读数摘要 | rc |
|---|---|---|
| `bash .pi/plans/wake-mechanism-r1/gate.sh` | `PASS A plugin wake design` / `PASS B hub wake agreement` / `PASS C reviewer` / `SUMMARY pass=3 fail=0 skip=0` | **0** |
| `bash .pi/plans/wake-mechanism-r1/gate.sh --lane a` | `PASS A plugin wake design` / `SUMMARY pass=1 fail=0 skip=0` | 0 |
| `bash .pi/plans/wake-mechanism-r1/gate.sh --lane b` | `PASS B hub wake agreement` / `SUMMARY pass=1 fail=0 skip=0` | 0 |
| `gateplan check .pi/plans/wake-mechanism-r1` | `SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0` | **0** |
| `bash .pi/plans/closeout-20261220/gate.sh --lane m1` | `PASS m1 decision docs` / `SUMMARY pass=1 fail=0 skip=0` | **0** |
| `bash .pi/plans/closeout-20261220/legs/m1-docs.sh` | `PASS d1-resumeOnly` / `p1-merge` / `p2-reasons` / `boot-silence` / `truncated-policy` / `hub-notice` / `m1-report` / `wake-gate` / `gateplan-m1`（9/9 PASS） | 0 |
| `grep -c "resumeOnly" PLUGIN-WAKE-DESIGN.md HUB-WAKE-AGREEMENT.md` | PLUGIN=**9**、HUB=**24** | — |
| `grep -c "推荐新端点" HUB-WAKE-AGREEMENT.md` | **0**（旧推荐形状已清除） | — |
| `wc -l PLUGIN-WAKE-DESIGN.md HUB-WAKE-AGREEMENT.md` | 203 / 160 行 | — |
| `ls -l …/keepalive-impl-r1/NOTICE-wake-restart.md` | 存在，1384 bytes，`grep -q update` 命中 | — |

## 3. 正控 / 阴控说明

**正控（断言真有牙、裁定确实落盘）**
- `m1-docs.sh` 9 项断言全部 PASS：`resumeOnly` 在两份文档均存在且旧「推荐新端点…wake」不存在；`no-drain-progress` 与 `cwd_mismatch` 已入 HUB 协定；`spawn-hour-cap` 两份文档均有；HUB 含 `boot-brief` 沉默说明；`truncated` 口径两份文档均有；hub 通知文件存在且含 `update`。
- `wake-mechanism-r1/gate.sh` 全 lane `pass=3 fail=0`、`gateplan check` `FAIL=0`，确认文档/legs 清理未破坏原设计门。
- 清理后的 `a1-design.sh` / `b1-agreement.sh` 单 lane 复跑均 `pass=1 fail=0`（未放水）。

**阴控（反向变异必红）**
- **旧形状阴控**：`grep -c "推荐新端点" HUB-WAKE-AGREEMENT.md` = **0**（若残留旧推荐则 `d1-resumeOnly` 断言必红）。
- **resumeOnly 变异阴控**：把两份文档复制到 `/tmp` 临时目录并删除所有 `resumeOnly` 行（`grep -v resumeOnly`），`d1-resumeOnly` 的 grep 断言判为 **RED（预期）**，证明该断言不是空转；随后 `rm -rf` 临时目录，未改工作区文档。
- **hub 通知阴控**：gate 断言 `[ -s NOTICE ] && grep -q update`，若缺文件/缺 `update` 即 FAIL（本地文件实测存在且命中）。
- **无越界**：`git diff --cached --stat` 为空（无 staged）；本 lane 未改产品代码/未 commit/tag/push；未重启 hub、未写生产状态。

## 4. 验收

- 正控 + 阴控记录：见 §3。
- 命令读数：`bash .pi/plans/closeout-20261220/gate.sh --lane m1` → `SUMMARY pass=1 fail=0 skip=0`；`bash .pi/plans/wake-mechanism-r1/gate.sh` → `SUMMARY pass=3 fail=0 skip=0`；`gateplan check .pi/plans/wake-mechanism-r1` → `FAIL=0`。

gate 退出码：0

## 5. 残余问题

- hub 侧监听通知后，update 脚本/重启需等协同机制彻底完成且由 hub 侧执行；本轮仅写通知，未执行、未改 hub 代码/状态。
- m5/m6 leg 的 `export D` 修复已由主管批准并落入（不改断言逻辑）；m5/m6 报告与内容不在本 lane 范围。
- 工作区同时存在 m2/m3/m4 并行 lane 对产品代码的未提交改动，与本 lane 无关（本 lane 未触碰）。
