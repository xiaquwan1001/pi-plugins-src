# LANE-m2 —— wake Phase 1 plugin 侧硬化

**lane**：m2（worker）｜**基线**：`~/pi-plugins` HEAD `514230c` + 本 lane 工作区改动
**写面**：`pi-taskboard/src/wake-offline.mjs`、`pi-taskboard/src/pump.mjs`、`pi-taskboard/src/cli.mjs`、`pi-taskboard/test/wake-offline.test.mjs`、`pi-taskboard/CHANGELOG.md`、本报告（未改 package.json/registry/lock；未 commit/tag/push；未写生产状态）

## 1. 改动清单

1. **hub 行 cwd 真源 + `cwd_mismatch`**（`pi-taskboard/src/wake-offline.mjs`）
   - 预检 `GET /v1/sessions?limit=1000` 命中目标行后，取 `row.cwd`（trim）校验：缺失或与 taskboard DB 目标 cwd 不一致 ⇒ 硬拒 `cwd_mismatch`（审计 detail 带 `hubCwd`，0 POST）。
   - 白名单 `allowed()` 校验与 `POST /v1/sessions {id,cwd}` 的 `cwd` 均改用 hub 行 cwd；原「DB cwd 不在白名单/目录不存在 ⇒ 0 网络调用」的早退门保留（fail-closed，避免白名单外目标先发网络请求）。
   - 状态硬拒顺序不变（`readOnly→child-session`、`inactive`、`handed-off`、`already-live`），其后 cwd 校验，最后 POST。
2. **`no-drain-progress` 防循环闸**（`wake-offline.mjs`）
   - `pump.wake_resumed` 事件 detail 记 `refsHash` = mailbox waiting refs 排序后 sha256 前 16 hex。
   - 每拍对候选计算当前 refs 指纹；若最近连续 `N` 次 resumed 的 `refsHash` 均与当前相同（默认 `N=2`，`PI_TASKBOARD_WAKE_MAX_STALE_RESUMES` 可调）⇒ 硬拒 `no-drain-progress`（0 POST，审计 detail `{refsHash, staleResumes}`）；refs 变化后指纹不同 ⇒ 自动清零恢复。
3. **`truncated` 简单化保守兜底**（`wake-offline.mjs`）
   - 列表响应 `truncated:true` 记入缓存但**不翻页**；列表未命中时仍只做一次 `GET /v1/sessions/:id` 单条探测：仅 `readOnly:true` 归 `child-session`，200 非 `readOnly`（窗口外会话）与 404 均归 `unknown` 硬拒，绝不误 POST；拒绝审计带 `truncated:true`。命中列表行时不受 truncated 影响。
4. **pump/cli 暴露并 await `wake` 汇总**（`pi-taskboard/src/pump.mjs`、`pi-taskboard/src/cli.mjs`）
   - `pump.mjs` 的 `result.wake` 由不可写改为 `writable/configurable`（仍不可枚举，`pumpOnce` 同步返回语义不变；opt-in 关无 `wake` 字段）。
   - `cli.mjs` `pump` 分支结单前 `await result.wake`，把汇总以可枚举属性写回 `result.wake`：`--json` 输出含 `wake` 对象（不再被 JSON.stringify 丢弃），文本输出追加 `wake candidates=... attempted=... resumed=...` 行；退出码仍以派发结果为准（设计「或可选 --wake-strict」未引入，保持简单）。
5. **测试**（`pi-taskboard/test/wake-offline.test.mjs`）：16 → **27** 条（+11，含子用例），既有 16 条语义保留（仅给预期会 POST 的假 hub 行补上 `cwd: g.cwd` 以配合 cwd 真源）。
6. **`CHANGELOG.md`**：新增「未发布 — wake Phase 1 硬化」条目。拒绝原因词表已覆盖断言 `spawn-hour-cap`（既有用例 `spawn-hour-cap via countSpawnsThisHour` 保留）。

## 2. 正控 / 阴控实测读数（`node --test pi-taskboard/test/wake-offline.test.mjs`）

| 类别 | 用例 | 实测 |
|---|---|---|
| 正控 | hub 行 cwd == DB cwd ⇒ GET 预检 1 次 + 主令牌 POST `{id,cwd}` 1 次、无 boot/prompt、`pump.wake_resumed` 1 条；已 live 后只预检不再 POST | PASS（`wake1.resumed=1`，`posts=1`，`already-live` 后 `posts` 仍 1） |
| 正控 | hub 行 cwd 为真源：POST body `{id, cwd: g.cwd}` 等于 hub 行 cwd | PASS |
| 阴控 | hub 行 cwd 与 DB cwd 不一致 ⇒ `cwd_mismatch`，0 POST（审计 detail `hubCwd`） | PASS（`attempted=0`，`posts=0`，rejected=1） |
| 阴控 | hub 行缺 cwd ⇒ `cwd_mismatch`，0 POST | PASS |
| 正控/阴控 | `no-drain-progress`：同 refs 第 1/2 拍各 resume 1 次（posts=2），第 3 拍硬拒 `no-drain-progress`（posts 仍 2，`staleResumes=2`，`refsHash` 16 hex 且与 resumed 事件一致）；新增 waiting ref 使指纹变化后恢复 resume（posts=3） | PASS |
| 阴控 | `truncated:true` 列表 + 窗口外目标详情 200 非 readOnly ⇒ 仅 1 次单条探测（不翻页）、`unknown` 硬拒、0 POST、审计 `truncated:true` | PASS |
| 正控 | `truncated:true` 但列表命中目标行 ⇒ 正常预检并 POST 1 次 | PASS |
| 正控 | CLI `pump --once --json` await wake ⇒ JSON `wake.resumed=1`（对象，非 Promise）；文本模式含 `wake candidates=` 行 | PASS |
| 阴控 | CLI opt-in 关 ⇒ JSON 无 `wake` 字段；`pumpOnce` 无 `wake` 属性；0 网络调用 | PASS |
| 阴控（既有） | opt-in 关 0 调用；`inactive`/`handed-off`（平铺+lineage）/`unknown`/`child-session`/`cwd_not_allowed`/`no-primary-token`/`spawn-hour-cap`/`hourly-cap`/`retry-cap`/冷却退避 全部 0 误 POST | PASS |

## 3. 验收命令读数

- `node --test pi-taskboard/test/wake-offline.test.mjs`：`tests 27 / pass 27 / fail 0`，rc=0。
- `node --test pi-taskboard/test/*.test.mjs`：`tests 158 / pass 158 / fail 0`，rc=0（基线 147 + 本 lane 新增 11）。
- `bash .pi/plans/closeout-20261220/gate.sh --lane m2`：`PASS m2 wake impl` / `SUMMARY pass=1 fail=0 skip=0`，rc=0。
- gate 退出码：0

## 4. 残留 / 不在本 lane 范围

- **hub 侧 `resumeOnly` additive（D1 双保险）**：未实现（仅 plugin 侧预检「未知 id 不 POST」）；hub 侧在本 lane 之外。
- **hub 重启**：未执行（按用户裁定：机制完成后由 hub 侧跑 update 脚本；本 lane 不动 hub/systemd/生产状态）。
- **`truncated` 翻页**：按用户裁定的简化口径不做翻页（窗口外目标保守硬拒 `unknown`，可能漏唤醒但绝不误 POST）。
- **`--wake-strict` 退出码**：设计标可选，本 lane 未引入（退出码仍以派发结果为准）。
- 并发 lane 也在改 `pi-taskboard/package.json`/CHANGELOG 等（m1/m3），本 lane 未触碰这些非写面文件；未 commit/tag/push。
