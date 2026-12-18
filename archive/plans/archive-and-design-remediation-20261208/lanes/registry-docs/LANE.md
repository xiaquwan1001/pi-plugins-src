# LANE registry-docs（2026-12-08）

## ① 边界（只写这些）
`registry.tsv`、生成物 `README.md` / `sessions.md`、`pi-mailbox/{README.md,contract.md}`、
`pi-file-write-guard/README.md`、`pi-undo/{README.md,CHANGELOG.md}`。不碰包源码/测试、`.github/`、其它 plan 文件。

## ② 改动（file:line）
- `registry.tsv:25` 精简注释改为「pi-undo-stack 曾退役、同日晚复活」；`pi-sessions-index 退役` 保留。
- `registry.tsv:45`（→`README.md:81`）mailbox 摘要「pi-session-follow 与 pi-session-lock 复用」→「历史复用方已退役（2026-12-07）」。
- `registry.tsv:55`（→`README.md:90`）kit 摘要：实测 4 份未迁 tmp+rename，补 `pi-mailbox/src/contract.mjs:44-63`，
  写明「`pi-mailbox/contract` 是对外契约出口（外部仓直接 import，不能加 kit 依赖），是第二真源」。
- `registry.tsv:57`（→`README.md:74`）name `pi-undo`→`pi-undo-stack`；install 补 `npm:pi-undo-stack@0.1.4`（与 `pi-undo/package.json` name/version 一致）。
- `pi-undo/README.md:1,9` 标题与包名表述统一为 pi-undo-stack，注明「目录名仍为 pi-undo」；`pi-undo/CHANGELOG.md:5-8` 同口径。
- `pi-file-write-guard/README.md:7` 「44 条用例」→「71 条用例」（当次 `tests 71` 实测）。
- `pi-mailbox/README.md:133`、`pi-mailbox/contract.md:33,129` 退役复用方同句清理。
- `README.md`/`sessions.md` 由**一次** `python3 build.py --write` 生成（未手改）。

## ③ 验收读数
- gate：`bash …/gate.sh --lane registry-docs` → `pass=6 fail=0 skip=0` `rc=0`。
- `python3 build.py --check` → `无漂移` `rc=0`（write 后）。
- 用例数：`npm test -w pi-file-write-guard` → `ℹ tests 71`（pass 71 fail 0）。
- name 列可解析性：`python3 bin/pi-plugins path undo` / `path pi-undo-stack` / `path pi-undo` 均输出
  `/home/xuqianhui/pi-plugins/pi-undo` `rc=0`（`match()` 按 name/path/summary 子串匹配，目录名未变）。
- `retired_names()` 复核：`pi-undo-stack` 不被判退役、`leaks=[]`（doctor 退役残留仍绿）。
- 阴性控制：registry 改回旧句 → `build.py --check` `drift README.md` `rc=1`；还原 → `rc=0`。
- `git status --porcelain`：仅本 lane 文件 + 其它 lane 的 `.github/workflows/ci.yml`、`release.sh`、
  `scripts/prepublish-scan.mjs`（并发写者，非本 lane 产物），未见意外改写。

## ④ 跨 lane / 风险
- 测 4 份副本时 `code-fix` 尚未迁移 `pi-auto` bg/timer 与 `pi-session-integrity`；若该 lane 随后落地，
  registry:55 的「4 份未迁」与「第二真源」说明需由 L0 按新实测微调（mailbox 契约出口那份不应迁）。
- 71 是 `code-fix` 加例**之前**的读数；若它补 `not_read` 用例变 72，需同步 `pi-file-write-guard/README.md:7`。
- `sessions.md` 是 live 快照，计数随在跑会话变化，非漂移。
