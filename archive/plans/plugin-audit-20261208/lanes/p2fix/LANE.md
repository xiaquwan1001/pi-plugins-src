# LANE p2fix — 复核 P2 清理 + 注册表刷新

## ① 边界
只碰：`context-meter/package.json`、`pkgjson-expected/context-meter.json`、`pi-undo/extensions/undo.ts`、
`pi-agent-handoff/extensions/pi-agent-handoff.ts`（仅模块头）、`registry.tsv`、`README.md`、`sessions.md`、
`context-meter|pi-undo|pi-plugin-kit/CHANGELOG.md`。未改 `gate.sh`/`pi-auto/**`/`pi-reload-queue/**`/`pi-mailbox/**`；
无 `git add/commit/stash`（`git diff --cached` 空）、无 version bump、未跑仓级 `npm test`。

## ② 改动（file:line）
1. `context-meter/package.json:4` description 去掉「auto-injected factual notices at 40/60/80%」→ 纯读数（工具 + `/context` + 底栏阈值标记，明写不注入）；`pkgjson-expected/context-meter.json:3` 同句同步（其余字段未动）。`context-meter/CHANGELOG.md` 记一条。
2. `registry.tsv:55` 措辞收窄：`/proc` stat 解析「只在这里」（gate 机检）；原子写改成「kit 提供 `writeJsonAtomic`，但 pi-auto bg/timer store、`pi-session-integrity/src/paths.mjs` 仍各自 tmp+rename」。3 处调用**未动**，收进 `pi-plugin-kit/CHANGELOG.md`「后续可做」。
3. `pi-agent-handoff/extensions/pi-agent-handoff.ts:38` 删掉「or that the release the option ships in is still pending」。
4. `pi-undo/extensions/undo.ts:38` `sidOf` 形参换结构化类型 `{sessionManager:{getSessionId():string|null}}`
   （带注释说明原因），`:152/:156/:166` 三处 `ctx as unknown as ExtensionCommandContext` 全部消失（`:48` 也不用 cast）。
   `pi-undo/CHANGELOG.md` 记一条。
5. `pi-plugins refresh` 重建 `README.md`/`sessions.md`（kit/mcp 行进表、原创 10→12、settings 首项换 worktree 检出）。

## ③ 验收读数（仓库根实跑）
- `python3 build.py --check` → `无漂移` rc=0；`docs-health --brief` → `0 FAIL / 0 WARN / 0 NOTE · 184 文档 · 16 项目` rc=0。
- `bash .pi/plans/plugin-audit-20261208/gate.sh --lane docs --fast` → `SUMMARY pass=2 fail=0 skip=2 fast=1` rc=0。
- `bash .pi/plans/plugin-audit-20261208/gate.sh --lane docs`（不带 --fast）→ `SUMMARY pass=3 fail=1 skip=0 fast=0` **rc=1**，
  唯一红：`FAIL S:mono:full rc=0`（内层 `FAIL C:contract`），见 ④。
- `MONOREPO_ALLOW_DIRTY=1 bash .pi/plans/monorepo-20261206/gate.sh --fast` → `SUMMARY pass=23 fail=1 skip=6 fast=1`，
  唯一红 `FAIL C16 pi-auto 会话状态回灌不变量 回灌丢字段: phase=idle-wait`。
- `npm run typecheck` rc=0；`npm test -w pi-undo` 14/14、`npm test -w pi-context-readout` 13/13。
- `node pi-mailbox/bin/contract-check.mjs` → `SUMMARY pass=18 fail=1`（同 C16）。
- 阴性控制（修完即验，改坏前先 cp 备份、还原后 `cmp` 字节一致）：
  ① 给 `README.md` 追加一行 → `--lane docs --fast` **rc=1**（`FAIL A:registry 与目录一致 drift README.md`）→ `cp` 还原 → **rc=0**；
  ② `undo.ts` 的 `sidOf` 形参加一个宿主没有的必填字段 → `tsc` **rc=2**（4 处 TS2345，三条调用点真被检查）→ 还原 → `tsc` **rc=0**、`cmp` 一致。

## ④ 跨 lane / 风险
- `--lane docs` 唯一红项 = `S:mono:full` 里的 **C16**：autowake lane 让 `pi-auto/src/units/session/start.ts:52`
  在 keepAlive 且无等待件时 `rt.touch(ctx,{phase:"idle-wait"})`，而 `pi-mailbox/bin/contract-check.mjs:715` 仍断言 `phase==="start"`。
  语义是 autowake 改的 ⇒ C16 归它（已由 L0 转派），我不改 `pi-mailbox/**`。`--lane all --fast` 另有两条红
  （`A:rl 工具文案讲续轮`、`A:auto 回归用例存在` = autowake 未落地），同属该 lane。
- **任务文本笔误**：`gate.sh --lane p2fix` 不存在（lane 表为 gates/undo/small/switch/hub/kit/mcp/split-si/
  split-handoff/autowake/docs；PLAN 里本 lane 也叫 `docs`），wf3.js 是 LANE_NAME 代进 gate 命令才写成 p2fix。
  实际验收按 `--lane docs`。下轮别再按 `p2fix` 跑。
- `sessions.md` 重生成 116 行变动 = session 库新增/提及计数变化，非手改；`build.py --check` rc=0 即自洽。未发布/未 bump；release note 仍需点名 kit 0.1.0 / mcp-stdio-server 0.1.0 / pi-session-integrity 0.5.0 发布顺序（REVIEW P2c）。
