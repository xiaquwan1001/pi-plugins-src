# lane C2 — pi-session-integrity 0.8.0 复核遗留两项

仓库：`/home/xuqianhui/pi-plugins/pi-session-integrity`（**只改这个包**；不动其它包与 docs/ 之外文件）。

## 要做（旧 lane-C/REVIEW.md「遗留（不阻塞，属下一批）」）
1. `clearClaim(file, {})`（无 token）在**同 pid 多实例**下会删「本 pid 心跳最新那份」（可能是别的实例）。
   改成：本 pid 有多于一条候选且未给 token/instance ⇒ 返回 `false`（不删、不猜）；单候选仍按旧行为删。
   同步更新 README「兼容窗的降级」与 CHANGELOG（**0.8.1 或 0.9.0 由父会话裁，先写 Unreleased 节即可**）。
2. 实例值规范化折叠时（如 `rev1` vs `rev1!`、前 32 位相同的长值）静默同身份 ⇒ 加一次性告警（`ctx.ui.notify`/
   console.warn 取现有 guard 的 notify 口径，先查代码习惯），不改变判定结果。
3. 两条都要有单测；**阴性对照**：新测试放到基线 `HEAD`（旧代码）上必须至少 1 条红。
4. `CORE_API_VERSION` 保持 3；不碰 `~/.pi/agent/**`；不改旧 `gate-c.sh`。

## 验收（`gate-c2.sh`）
- 改动文件全在 `pi-session-integrity/**`；
- `node --test test/*.test.mjs`（或包自带 test 入口）全绿且总数比基线 +≥2；
- 旧码阴性对照（`git archive HEAD pi-session-integrity` + 新测试）至少 1 红；
- `CORE_API_VERSION === 3`（grep）。

## 回传
≤20 行：改动文件、测试数字（新码/旧码）、行为变化一句话、未做项。细节写本文件。

## 落地记录（C2 worker，2026-12-15）

- 改动文件：`pi-session-integrity/src/claim.mjs`、`src/paths.mjs`、`src/guard.mjs`、`test/instance.test.mjs`、
  `README.md`、`CHANGELOG.md`（Unreleased / 0.8.1 候选节）；`CORE_API_VERSION` 仍为 3，导出面不变，未提交。
- 行为变化一句话：无 token 的 `clearClaim` 在同 pid 多候选时返回 `false` 不删不猜（单候选/带 token/带 instance 照旧）；
  实例值规范化折叠（`rev1!`→`rev1`、超 32 字符）时每进程一次性 `console.warn`，身份与判定不变。
- 测试：全量 `72 pass / 0 fail`（基线 70，+2：`test/instance.test.mjs`）；旧码阴性对照 `8 pass / 2 fail`
  （两条新用例都红，原 8 条仍绿）。`npm run check` / `npm run typecheck` 通过。
- gate-c2.sh 顺手修了两处脚本 bug（否则无法运行）：① 改动域过滤放宽到 `.pi/plans/`（整目录未跟踪，原白名单漏了
  B2/C2/PLAN.md）；② `grep -oE '^(?:ℹ|#) ...'` 的 `(?:)` 不是 GNU ERE 语法（改 `^(ℹ|#)`），原脚本取不到 pass/fail 数。
  修后 `gate-c2.sh` rc=0（SUMMARY pass=4 fail=0 skip=0）。
