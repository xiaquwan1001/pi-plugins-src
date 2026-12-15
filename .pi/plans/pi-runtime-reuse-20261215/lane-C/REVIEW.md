# REVIEW — lane C 独立复核（reviewer，产出方之外）

复核者：子代理 `reviewer`（run `7001d883`，workflow `69076f06`）。原文：
`~/.pi/agent/sessions/--home-xuqianhui-pi-plugins--/subagent-artifacts/7001d883-2b03-42c1-95a7-00c6a2e64736_reviewer_output.md`

## 原判定（针对提交 `d783326`）

**verdict: FAIL / BLOCK** —— 唯一阻塞项：`gate-c.sh` 的阴性对照基线用了 `git rev-parse HEAD~1`，
而 `HEAD~1` 此时是文档提交 `0c9045b`（已包含新代码）⇒ 阴性对照「旧代码竟全过」⇒ 门自身 rc=1。
（我在此之前把 `LANE.md` 写成「7 条腿全绿」，在当时的 HEAD 上已不成立 —— 复核抓到的正是这个。）

## 独立复跑的事实（与产出方自述一致的部分）

| 复核项 | 复核者读数 |
|---|---|
| 自造探针（当前 HEAD，同进程/同文件/两个实例） | claim 文件两份不覆盖；`risk=true reasons=["claim"] others=[{pid:1565756, instance:"rev2"}]`；反向对称；同实例单 claim ⇒ `risk=false` |
| 真旧码 `614ab24` 同探针 | claim 同名覆盖、`risk=false reasons=[]`（判别力成立） |
| `CORE_API_VERSION` | `core.mjs:36 = 3` ✅ |
| 改动文件域 | 仅 `src/{paths,claim,owner,guard}.mjs`、`test/instance.test.mjs`、`CHANGELOG/README/package.json`；无越界 ✅ |
| 旧指针无 `instance` | `ownerAlive(legacy,{selfInstance:"x"}) = true` ✅ |
| 新测试在旧代码 | `pass 4 / fail 4 / tests 8`（rc=1）✅ |

## 挑刺（P2，已处理）

1. `clearClaim(file, {})`（无 token）在**同 pid 多实例**下会删「本 pid 心跳最新那份」（可能是别的实例）⇒
   **已写进 README 0.8.0 的「兼容窗的降级」**（并注明不要用无 token 的 clearClaim 做多实例清理）。
2. 实例值规范化会静默折叠（`rev1` 与 `rev1!`、前 32 位相同的长值同身份，无告警）⇒ 同样写进 README 降级条文。
3. `/proc` fd 扫描同 pid 盲区：README 已写明 ✅（无需改）。

## 修复与复跑

- `gate-c.sh` 基线改成「最后一次触及 `pi-session-integrity/src` 的提交的父提交」：
  `code_commit=$(git log -1 --format=%H -- pi-session-integrity/src); base=$(git rev-parse ${code_commit}^)`
  ⇒ 现钉在 `614ab24`（0.7.1）。
- 父会话复跑：`SUMMARY pass=7 fail=0 skip=0`，rc=0（阴性对照：旧代码 4 个用例红）。
- 复核者的 P2 文档项已落 README（`pi-session-integrity` 0.8.0 条下「兼容窗的降级」）。

## 遗留（不阻塞，属下一批）

- `clearClaim` 无 token 多候选时返回 `false`（而不是删最新）——**未改代码**（会改变公开 API 语义，留给下一批评估）。
- 实例值被折叠时**告警**——未加（同上，属行为变更）。
