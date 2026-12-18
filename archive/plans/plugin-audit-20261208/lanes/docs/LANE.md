# LANE docs — 收口（registry/README/sessions/CHANGELOG + 全量门）

## ① 边界
改：`registry.tsv`、`README.md`、`sessions.md`（后两个 refresh 生成）、12 个 `CHANGELOG.md`；另经 supervisor 放权 3 处精确修改：
`pkgjson-expected/{pi-agent-handoff,pi-file-write-guard}.json`、`pi-mailbox/bin/contract-check.mjs` 的 C15 判据体。
未碰根 `package.json`/`package-lock.json`（workspace 已由 kit/mcp lane 同步，核过一致）；未 `git add`/`commit`/`stash`（`git diff --cached` 空）、未 bump version、未跑仓级 `npm test`。

## ② 改动清单（file:line）
- `registry.tsv:9` 新 install 写法 `workspace 内部依赖: <消费包列表>`（自由说明只在段尾括号，doctor 的 `install_segments` 只认 `settings.json:`）。
- `registry.tsv:55` **pi-plugin-kit** / `:56` **mcp-stdio-server** 登记「配套工具」，install = workspace 内部依赖（消费包 + 精确 pin 0.1.0 + 发布顺序）。
- `registry.tsv:53` pi-auto 补「启动面 = `pi-hub boot`」；`:39` pi-context-readout → 「纯测量、不催办」；`:57` pi-undo → 「`/tree` 的快捷入口」（含首条消息由宿主回根）。
- `registry.tsv:37` pi-agent-handoff 如实写 switch lane 事实：settings.packages 暂钉 `~/work/pi-subagents-7db673d4`（含 #3383）、`timeoutAnswer=take` + `promptTimeoutMs=5000`、
  **上游发版后切回 `npm:pi-subagents`**（registry 无独立 pi-subagents 行，故记在桥接它的这行）。
- `README.md`/`sessions.md`：`pi-plugins refresh` 重建（`README.md:83` 配套工具 3→5、`:88` pi-auto 启动面、`:95` load-order 现读 live settings）；`python3 build.py --check` 无漂移。
- CHANGELOG（行为变化单独成节）：`context-meter:3-14`（只测不催；撤回本 Unreleased 里已被 D2 删掉的 `PI_CONTEXT_READOUT_ADVICE`/`options.advice`/「17→22」）、
  `pi-undo:3-20`、`pi-agent-handoff:3-24`（D3 三段文案 + D5.4 拆分/原子写/测试 60→70）、`pi-wechat-gateway:3-21`、`web-search:3-14`、`pi-auto:3-5`、`pi-mailbox:3-7`（C19）、
  `pi-session-integrity:12-15`（hub 消费的导出名）、`pi-reload-queue:3-7`（R2.9 提到新 `## Unreleased`）、`pi-plugin-kit:3-8`。`pi-file-write-guard`/`mcp-stdio-server` 已有本轮条目，未重复。
- 放权项：`pkgjson-expected/pi-agent-handoff.json:42,63`（`files`+`src`、`dependencies.pi-plugin-kit`）、`pi-file-write-guard.json:58`（同 dependencies）；
  `contract-check.mjs:585-589` C15 同读 `src/brief.ts` 与 `extensions/pi-agent-handoff.ts`，注释写明「不许放宽成任一文件出现 32768 就算过」。

## ③ 验收读数（仓库根）
- `bash .pi/plans/plugin-audit-20261208/gate.sh --lane docs` → **rc=0**，`SUMMARY pass=4 fail=0 skip=0 fast=0 lane=docs`（含 `S:typecheck`、`S:mono:full pass=31 fail=0`）。
- `MONOREPO_ALLOW_DIRTY=1 … gate.sh --lane all` → **rc=0**，`SUMMARY pass=54 fail=0 skip=0 fast=0 lane=all`。
- `MONOREPO_ALLOW_DIRTY=1 bash .pi/plans/monorepo-20261206/gate.sh` → **rc=0**，`SUMMARY pass=31 fail=0 skip=5 fast=0`。
- `docs-health --brief` → `0 FAIL / 0 WARN / 0 NOTE · 184 个文档`（rc=0）；`npm run typecheck` rc=0；`build.py --check` 无漂移；`contract-check` `pass=19 fail=0`。

## ④ 阴性控制（改坏 → 红 → 还原 → 绿）
1. 删 `registry.tsv` 的 pi-plugin-kit 行 → `python3 build.py --check` **rc=1**（`drift README.md`）→ 还原 **rc=0**（`无漂移`，`diff` 一致）。
2. `sed -i 's/纯测量、不催办/纯测量（不催办）/' README.md` → **rc=1** → 还原 **rc=0**（`RESTORE-OK`）。
3. `docs-health --brief --root /tmp/dhneg`（AGENTS.md 11.8 KB 夹具）→ **rc=1**（`FAIL size … > 10 KB`）；删夹具 → **rc=0**（证明 A:docs-health 不是恒绿）。
4. C15（supervisor 要求）：`src/brief.ts` `32 * 1024`→`64 * 1024` ⇒ `node pi-mailbox/bin/contract-check.mjs` **rc=1**（`FAIL C15 … → 65536（需 32768）`，`pass=18 fail=1`）→ 还原 **rc=0**（`pass=19 fail=0`）。
5. 基线：同步后 `node -e`（`delete version` 再 `JSON.stringify`）逐字相等 → `pi-agent-handoff MATCH` / `pi-file-write-guard MATCH`；**key 顺序也算**，`dependencies` 必须仍在这两个 package.json 最后一位。

## ⑤ 跨 lane / 风险
- 起点 `--lane all` rc=1 `pass=51 fail=3`：`A:blob:pi-agent-handoff`、`A:blob:pi-file-write-guard`（基线缺 kit 依赖/`src`）、`C15`（常量迁到 `src/brief.ts`）——按 supervisor 裁定 A 由本 lane 精确修完，现全绿。
- 仍属别人、未越界：`context-meter/package.json` description 还写「auto-injected at 40/60/80%」（small lane 已记；改需同步 `pkgjson-expected/context-meter.json`，gates lane）。
- `sessions.md` 是快照（会话库 adopt/prune 后重扫，本轮计数整体下降），不参与 `--check`。
- 发布风险：kit / mcp-stdio-server / pi-session-integrity 0.5.0 都未发 npm，而消费包已精确 pin ⇒ 发布顺序写进各自 CHANGELOG 与 registry（hub 的 `^0.5.0` 由 hub lane 记）。
- L0 提交后再跑**不带** `MONOREPO_ALLOW_DIRTY` 的全量门，D:clean 才算真验过。
