# pi-taskboard 功能补完检查（对比 y700-elden / lobcorp-remake-rs 的 index/task 体系）

> 2026-12-17。目标：在通知各项目 agent 接线 pi-taskboard 之前，核对参考项目的「任务指针 / 轮回已完成任务 / 进度描述 / 任务等级与时效性」等机制，
> 补齐 pi-taskboard 缺失能力，使机械板与原项目脚本/文档**等价或更广**。实现后见 `pi-taskboard`（59 用例）。

## 1. 参考机制（实测出处）

| 能力 | y700-elden 出处（实测） | lobcorp-remake-rs 出处（实测） |
|---|---|---|
| 任务指针（当前真相唯一入口 + 自动更新） | `INDEX.md` §0 最近轮次指针 + `TASKS/README.md` 章节路由；`scripts/close-txn.sh` 收口刷新 | `docs/STATUS.md`（最新轮次/现态）+ `docs/INDEX.md` §0 三步读法/时间权重；`tools/check_doc_pointers.py --check`、`tools/check_doc_status.py --check` 检漂移 |
| 轮回到归档（最近窗口 + 旧项下沉） | INDEX §0 超窗轮次逐字下沉 `TASKS/sessions/`（`scripts/doc-sink-verify.py`）；`TASKS/next/T*.md` 收口项下沉 | `runs/INDEX.md` 只列最近 20 lane（`tools/runs_index_regen.py` 显式 BEGIN/END 生成块 + `--write/--check/--dry-run`，排序键 `(mtime DESC, dirname ASC)`，旧全文归档 `runs/_archive_manifest/`）；`docs/PLAN.md` 分卷 `PLAN_ARCHIVE/` |
| 进度描述 | `TASKS/sessions/<date>-第N轮.md` 逐轮回执；`TASKS/next/T*.md` 现状行 | `docs/PLAN.md` 每轮 §N 正文（append-only）；`runs/<lane>/REPORT.md` 标题 + 「结论一句话」 |
| 任务等级 | `TASKS/next/` 优先级标注（如 `P1/P3 件`）、`TASKS/UPSTREAM.md` 阶段词表（7 态） | `TASK_BOOK.md` 里程碑 M0–M4 + 项目原则 P1–P4；`docs/REFERENCE/DECISION_PENDING.md` 待裁表 |
| 时效性 | `.pi/pending/ledger.jsonl` `trigger.date/condition/event` + `scripts/pending-queue.py --due/--date/--brief`；`TASKS/UPSTREAM.md` 静默天数/到期日；`host-queue/queue.json` `every_minutes` 节流 | `docs/INDEX.md` §0 W3「陈旧即失效」：STATUS 最新轮次日期必须 ≥ PLAN 最末 § 日期，落后即 `--check` FAIL；过期/作废数字必须就地标记 |
| 机器可读任务台账 | `.pi/pending/ledger.jsonl`（id/kind/title/action/trigger/owner/state/gate/evidence/note） | `docs/truth-cards/*.md` + 机器真源 json + `tools/gates_index.py` / `runs_index_regen.py` 幂等生成块 |

## 2. 补完对照（pi-taskboard 实现，schema v2）

| 要求 | 参考口径 | pi-taskboard 落地（更广处） | 验证 |
|---|---|---|---|
| 任务等级 | y700 临时标注 / lob 里程碑原则（文档层、非机器字段） | `level` 列 `p0..p3`（默认 `p2`），与数值 `priority` 正交，可排序/过滤/更新；`create/update/list --level`；DB 校验非法即 exit 2（文档标注做不到） | `test/features.test.mjs` level 用例 |
| 时效性 | y700 `trigger.date` 到期求值（只出 prompt，不改任务可领性）/ lob W3 陈旧即失效（文档门） | `due_at`（`overdue` 标记，仍可领）+ `expires_at`（`stale` = 陈旧即失效：`ready=false`、自动 claim 跳过、按 id claim 报 `task-stale`、`--force` 越权、`update --expires-at` 续期）；`list --due/--stale`、`brief` 计数、pointer 到期段 | features 时效用例 + brief |
| 进度描述 | y700 `TASKS/sessions` 轮执 / lob PLAN §N（人工写文件） | `progress_note` 列由 `progress --note` / `note` 自动落到任务行（单事务、带 template token fencing），`show`/`list`/pointer 可读；事件流保留历史 | features progress_note 用例 |
| 轮回已完成任务 | y700 INDEX §0 下沉 + lob `runs/INDEX.md` 最近 20 + `PLAN_ARCHIVE`（文件级、手工/单脚本） | `rotate` 把终态任务置 `archived_at`（不删行/不删 events，保留审计）：默认每 board 保留最近 10 且完成 >3 天，`--keep/--older-than` 覆盖；`pump --once` 每拍自动轮转（无候选零写盘）；默认视图隐藏、`show` 可读、`list --archived` 包含；archived 拒改 | features rotate 用例 |
| 自动更新任务指针 | y700 close-txn 刷新 INDEX / lob `runs_index_regen.py` 显式标记块 + `--check` + `STATUS/PLAN/INDEX` 指针门 | `src/pointer.mjs`：`<!-- BEGIN/END generated:taskboard-pointer -->` 生成块（纯 DB 现算、无时间戳 ⇒ 重复 `--write` 逐字节幂等），块外逐字节不动；`index --write|--check|--dry-run`（漂移/缺文件 exit 1，可接门禁）；`config <board> --pointer-file F` 后任意写路径与 pump 收口**自动刷新**（旁路，失败不影响板状态）；文件路径可反查 board 归属；`PI_TASKBOARD_POINTER_FILE` 全局兜底 | features pointer 用例（块外保留/漂移/缺文件/dry-run 零写/自动刷新/幂等） |
| 迁移/兼容 | — | schema v1→v2 只加列迁移，旧任务 `level=p2` 可读 | features migration 用例 |

## 3. 明确不做/边界（避免与参考项目重复造）

- **不做文档真源**：各项目的 INDEX/STATUS/PLAN/truth-card 仍是项目文档 SSOT；taskboard 的 pointer 块只承接「任务板当前真相」（计数/ready/doing/blocked/到期/最近完成），可由项目文档嵌入或独立成文件，`index --check` 作为门禁。
- **不做周期触发/节流**：y700 `host-queue` 的 `every_minutes`/digest 仍归外部周期触发层；需要 agent 处理的条目由 producer `taskboard create` 入板（沿用 OVERLAP-AUDIT 主从分工）。
- **不做人工审批闸**：y700 `pending/ledger` 的 `gate=send-approval` 等外部审批仍归项目自身；taskboard 只做任务状态机与租约。
- 不双写硬件额度（`slots`/`dev-lease`）；跨机不支持仍为已知限制。

## 4. 实测复核

- `npm test -w pi-taskboard` → **59 pass / 0 fail**（原 51 + 新 8）。
- `npm run typecheck -w pi-taskboard` → 0 错。
- `npm run check -w pi-taskboard` → import smoke ok。
- CLI 冒烟（临时状态根）：create --level p0 --due-at 2026-12-18 → list 显 LVL 列 → `index --file` 写出生成块 → 再 `index --check` rc=0 → `update --due-at none --level p1` rc=0。
