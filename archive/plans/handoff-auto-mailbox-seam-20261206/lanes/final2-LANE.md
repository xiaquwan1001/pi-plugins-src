# final-L4（非产出方，独立重跑；上轮 final-LANE 重派）

VERDICT: **APPROVE-WITH-NITS**
## 1. 全量 gate 自跑（本次亲自跑，不引用他人数字）
| 命令 | rc | 关键行（逐字） |
|---|---|---|
| `gate.sh --lane all` | 0 | `== lane=all  PASS=22 FAIL=0 SKIP=0 ==`（A1a dirty=23、A1b 只本 lane、A2 无版本 bump） |
| `node pi-mailbox/bin/contract-check.mjs` | 0 | `SUMMARY pass=17 fail=0` |
| `bash pi-auto/test/lib.test.sh` ×3 | 0 / 0 / 0 | 三次均 `lib.sh gate: OK` |

## 2. closure（只核 3 条）
| # | verdict | 证据 |
|---|---|---|
| P2 idle 写盘绕过 merge | **CLOSED** | `grep -rn "writeState(" pi-auto/src pi-auto/extensions \| grep -v contract/paths.ts` → 仅 `runtime.ts:491`（`saveState` 内）；`runtime.ts:483-492` 写盘前 `readState(process.pid)` 合并三键 + 补 `procStart`；`idle.ts:33,42,52,88,111` 五处全改 `rt.saveState(rt.state)`；新用例 `pi-auto.test.mjs:1618-1642` 走真 fireIdle（`PI_AUTO_IDLE_NUDGE=20ms`→`settle`→等 inbox 到 1 条，断言 `idleNudges=1` 证明真写盘）后断言三键仍在；另有 `:1645` 静态口径用例断言 session/*.ts 内 `writeState(` 仅 runtime.ts=1 |
| P3 回灌进程身份闸 | **CLOSED** | `paths.ts:131-139` `procStartTime()` 取 `/proc/self/stat` 最后一个 `)` 后 index 19，`try/catch` 返回 undefined 不抛；`runtime.ts:454-461` 三支齐全；`runtime.ts:76-80` 注释已把 `REHYDRATE_MAX_AGE_MS` 降级为「只在没 procStart 时生效的兜底」；用例 `:1651-1715` 三支各一条（同 procStart+2h 前 ⇒ `renewDone` 保留且 audit `resumed:true`；procStart 不同 ⇒ 不回灌 + `resumed:false`；无 procStart+2h ⇒ 不回灌），走真 session_start 回灌而非直调函数，三支互相可区分 |
| P3 lib.test.sh 竞态 | **CLOSED** | `lib.test.sh:181` `prefix_hm="$(date +%H:%M)"` 一次取值，`:182` add 与 `:186` 断言共用；同类 `:170 prefix_day`；连跑 3 次 rc=0 |

## 3. 阴性控制（`/tmp/f2neg` = 工作树 rsync 副本，仓内 0 改动）
基线 `--test-name-pattern` 该用例 1/1 绿；删 `runtime.ts` `saveState` 里三行 `if (!state.renew… = disk.…)`（`runtime.ts:487-489`）后：`✖ idle 到点写盘不抹 daemon 标记`，红在 `pi-auto.test.mjs:1633` —— `AssertionError: fireIdle 整份重写抹掉 renewNudgeAt… actual: undefined, expected: '2026-12-06T14:35:41.857Z'`；还原（`diff` 与仓内一致）后整套 `node --test 'test/*.test.mjs'` `tests 74 / pass 74 / fail 0`。**用例对该修复真敏感，非空转。**

## 4. 越界
`git status --porcelain` 23 条全在 pi-auto(10)/pi-agent-handoff(5)/pi-mailbox(5) + 本批 `.pi/plans/...`(1) 与两个本批新测试文件(2)；`git diff -- '*/package.json'` 0 行、全 diff 无 `+"version"` 行 ⇒ 无越界、无版本变更。

## 5. 遗留（report-only，不阻塞）
- P3 `pi-auto/test/lib.test.sh:284,290,437`：同类「两次独立 `date +%F` 再与状态 marker 比对」（夜间 marker / `.trim-` marker），窗口仅在跨午夜，概率远低于已修的 `%H:%M`；建议同样先取 `d="$(date +%F)"` 复用。
