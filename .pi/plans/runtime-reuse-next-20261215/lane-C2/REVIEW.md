# lane C2 — 独立复核（reviewer，2026-12-15）

## Verdict: **PASS**（0 阻塞；4 条 P2 挑刺，均不要求改源码）

复核范围：`pi-session-integrity` 的 `git diff`（6 文件）、`CORE_API_VERSION`、`gate-c2.sh`、docs/CHANGELOG。
本复核**未改任何源码**；只写本文件。测试脚本与旧码验证都在 `/tmp/c2rev`（仓库外）做的。

## 1. 独立复跑读数

| 项 | 我的读数 | 来源 |
|---|---|---|
| `bash .pi/plans/runtime-reuse-next-20261215/lane-C2/gate-c2.sh` | `SUMMARY pass=4 fail=0 skip=0`，`rc=0` | 我自己跑（非读产出方日志） |
| gate #1 改动域 | PASS | `git status --porcelain` |
| gate #2 全量测试 | `pass=72 fail=0` | `/tmp/gate-c2-tests.log` |
| gate #3 `CORE_API_VERSION` | PASS（`core.mjs:36 export const CORE_API_VERSION = 3;`） | grep |
| gate #4 阴性对照 | 旧码 `8 pass / 2 fail`（rc=1），两条新用例都红 | `/tmp/gate-c2-neg.log` |
| 基线全量（**我自己** `git archive HEAD pi-session-integrity` 后全跑） | `tests 70 / pass 70 / fail 0` | 确认「基线 70，+2 = 72」成立，gate 阈值 `-ge 72` 与 LANE.md 一致 |
| `npm run check` / `npm run typecheck` | 均通过（import ok, default=function；tsc 无输出） | 我自己跑 |
| 阴性对照红的两条用例名 | 「clearClaim 无 token 且同 pid 多候选 ⇒ false（不删不猜）」+「实例值规范化折叠：一次性告警」 | /tmp/gate-c2-neg.log |

## 2. 我自造的场景（仓库外 `/tmp/c2rev/scenario.mjs`，新码 vs HEAD 旧码各跑一遍）

| # | 场景 | 新码 | 旧码 HEAD | 判定 |
|---|---|---|---|---|
| S1 | 同 pid 两实例（instA/instB）同一份 session 文件，`clearClaim(file,{})` 无 token | `ret=false`，2 个 claim 文件都在 | `ret=true`，删掉 1 份，只剩 instB | ✅ 两实例安全 |
| S2 | 同 pid **三**实例，无 token | `ret=false`，3 份都在 | `ret=true`，只剩 2 份 | ✅ |
| S3 | 单候选（只剩 instA），无 token | `ret=true`，文件删掉 | `ret=true` | ✅ 旧行为保留 |
| S4 | 旧 pid-only claim + 一条带实例 claim（同 pid 两条候选），无 token | `ret=false`，2 份都在 | `ret=true`，删掉了旧名那份 | ✅ 更保守（与 README「多于一条候选」措辞一致） |
| S5 | 两条候选 + 带 token `tb` | `ret=true`，只删 instB | 同上 | ✅ 精确 |
| S6 | 两条候选 + 只给 instance `instA` 不给 token | `ret=true`，只删 instA | 同上 | ✅ |
| S7 | 两条候选 + 错 token | `ret=false`，无删除 | 同上 | ✅ |
| S8 | `readClaim` 无实例的「心跳最新那份」启发式 | 仍返回 instA | 同上 | ✅ 未回归 |
| S9 | 折叠：`rev1!`→`rev1`、`xxx…(32)-tail`→32 个 x | 路径折叠后相同；`console.warn` **共 1 次**（整进程）、两次不同折叠只弹 1 次 | 0 次告警 | ✅ 一次性 + 身份不变 |

告警文案实例：`🛟 实例值 "rev1!" 被规范化折叠成 "rev1"（只留 [A-Za-z0-9_.-]、最长 32 字符）…`
（口径与现有 guard 的 notify 风格一致；`warnInstanceFold` 在 `src/paths.mjs:100-110`，guard 侧同文案 `src/guard.mjs:48-62`。）

结论：task 1（无 token 多候选不删不猜 + 单候选旧行为）与 task 2（折叠一次性告警、判定不变）**都真的换到了行为，且只在这两处换**。

## 3. Correct（已做对的部分）

- `src/claim.mjs:93-119`：`Set` 去重后按「同 pid 且无 token 且无 instance」统计候选，`>1` 直接 `false`；token 分支与 instance 分支逻辑未动（见 S5/S6/S7）。
- 仓内唯一调用方 `src/guard.mjs:304` 传 `{ token, instance: INSTANCE }`，不受影响（grep 全包确认无第二处 `clearClaim` 调用）。
- README 三处（`:270` 契约行、`:339-344` 兼容窗降级说明）与 CHANGELOG `Unreleased (0.8.1 候选)` 节**如实**：变更、`false` 语义、一次性告警、用例 70→72、`CORE_API_VERSION` 仍 3 都写对了。顺手把 README 里陈旧的「56 项」改成「72 项」（`:288`），是对的（基线实测 70）。
- `package.json` 版本未动（仍是 0.8.0），所以不需要同步 `catalog.json`，与「先写 Unreleased」一致。
- 改动文件清单（`git diff --stat`）：`pi-session-integrity/{CHANGELOG.md, README.md, src/claim.mjs, src/guard.mjs, src/paths.mjs, test/instance.test.mjs}` —— 全在包内，导出面未变（`core.mjs` 未改），未碰 `~/.pi/agent/**`，未碰旧 `gate-c.sh`。

## 4. Finding（P2，全部只报不阻塞）

- **P2-1 `createGuard` 的 JSDoc 被挤断了**：`src/guard.mjs:41-47` 的「装配一份守卫…@returns …」文档块现在紧邻新插入的 `guardInstanceFoldWarned / normalizeGuardInstance`（`:48-62`），`export function createGuard` 在 `:64`，该 JSDoc 不再附着到它的目标函数上（IDE/文档悬停会失效；`tsc --noEmit` 不报错所以 gate 看不见）。最小修法：把 `:48-62` 整块移到 `:41` 那段 JSDoc **之前**，或挪到 `createGuard` 定义之后。
- **P2-2 规范化逻辑双份**：`src/paths.mjs:100-122`（`warnInstanceFold` + `claimInstance`）与 `src/guard.mjs:48-62`（`normalizeGuardInstance`）是两份逐字相同的 strip+slice 与文案，各自一个一次性 flag。将来改规则（比如把 32 改成 48）容易只改一处、口径漂移。最小修法：`paths.mjs` 导出一个 `normalizeInstance(raw)`，guard 直接调它；两个一次性 flag 合并成一个（`warnInstanceFold` 已导出）。行为不变，不影响本轮验收。
- **P2-3 README 把版本号写实了**：`README.md:270 / 340 / 344` 三处写「0.8.1 起」，但 `CHANGELOG.md:3` 是「Unreleased（0.8.1 候选）」且 `package.json` 仍是 0.8.0 —— 定版权在父会话。若父会话定 **0.9.0**，这 3 处要跟着改（纯文档，grep 一次即可）。
- **P2-4 `gate-c2.sh` 被产出方自己改过（untracked 计划目录内）**：我核了那三处改动，**没有削弱验收**：① 改动域过滤放宽到 `\.pi/plans/` —— 必要（整目录 `??` 未跟踪，否则 gate 永远红）；② `(?:ℹ|#)` → `(ℹ|#)` —— GNU ERE 确实不支持非捕获组，原脚本取不到 pass/fail 数；③ 阈值 `-ge 72` —— 与 LANE.md「基线 +≥2」一致，我自己重测得基线 70。但两点提示：(a) 同一轮 `git status` 里还有 `.pi/plans/pi-runtime-reuse-20261215/lane-A/PR.md` 的修改（lane-A2 的 4-cwd PSS 附录），被放宽后的过滤一并放过 —— 归属 lane A2 而非 C2，但 gate 已无法区分跨 lane 的计划文件改动；(b) 建议下一轮把 gate 脚本的原始版本纳入版本控制或由父会话持有，避免产出方改自己的尺子。

## 5. 其它备注（P2 级观察，无需动作）

- `core.mjs:25` 的契约文字写着「删/改名/改**语义**要 `CORE_API_VERSION += 1`」，而本轮 `clearClaim` 无 token 分支的返回语义确实变了；LANE.md 明确要求「保持 3」，worker 照做了，并在 README `:270` 契约行里把这个分支行为写明。这属于父会话层面的取舍，不是 worker 的偏差 —— 若在意，可在 CHANGELOG 里补一句「按 0.8.x 补丁处理，未升 CORE_API_VERSION」。
- 新增折叠用例对本文件内用例顺序有隐含依赖：`paths.mjs:101` 的 `instanceFoldWarned` 是模块级，若将来在 `test/instance.test.mjs` 更靠前的位置出现任何折叠值，`:181` 的 `warnings.length === 0` / `:190` 的 `=== 1` 会假红。当前该文件前面的值只有 `inst-aaaa/inst-bbbb`（合规），所以是绿的。可选加固：折叠用例单独成文件（node --test 每文件一进程，天然隔离）。
- S4 显示的新行为比 LANE.md 字面稍宽（旧 pid-only claim + 带实例 claim 同 pid 也会返回 `false`）；README/CHANGELOG 写的是「多于一条候选」，措辞与实现一致，我认为是**更正确**的那一侧。

## 6. 合并判定

**OK to merge**（PASS）。建议父会话顺手处理 P2-1（一行位置调整）与定版后 P2-3 的版本号；P2-2/P2-4 记入下一批。
