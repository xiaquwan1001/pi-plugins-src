# LANE publish-prep（2026-12-08，不 publish）

## ① 边界（只写这些）
新增 `scripts/prepublish-scan.mjs`；改 4 个待发包的 `README.md`/`CHANGELOG.md` 与 2 处 `pi-mailbox` 注释。
不 publish、不 `git add/commit`、不 bump 版本、不改源码逻辑；不碰 `registry.tsv`/`README.md`/`.github/`/他包。

## ② 改动（file:line）
- **新增** `scripts/prepublish-scan.mjs`（189 行，node ESM，零依赖）：扫的集合 = 真实
  `npm pack --dry-run --json -w <dir>` 清单（不是 `files` 字段推断），逐文件按行匹配。
  block（exit 1）：`/home/<user>`（放过 `/home/<you>` 占位）、`/root/`、`/Users/<user>`、`~/pi-plugins`、
  `.pi/plans/<slug>/`、`sessions*.md`、`ghp_/gho_/npm_/sk-/AKIA/PRIVATE KEY`、11 位手机号、硬编码邮箱
  （`package.json` 的 author/maintainers/contributors 先剥掉）、`~/.pi/agent/{wechat-assistant,*credentials}`、
  路径级 `.env`/`node_modules/`/`test/`/`.pi/`。advisory（打印不阻塞）：`~/.pi/agent/<通用子目录>`
  ——按用户裁定，它是 agentDir 默认根的通用写法；`--strict` 时升级为失败。`--json` 给机检用。
- `pi-wechat-gateway/README.md:161` 设备示例 `cwd: /home/xuqianhui/lobcorp-remake-rs` → `<home>/my-project`
  （4 包里唯一真隐私项）；`:216,:229` 旧插件目录 `~/.pi/agent/wechat-assistant/…` → `<旧插件目录>`（通用占位）。
- `pi-mailbox/README.md:102` `ln -s ~/pi-plugins/pi-mailbox` → `/path/to/pi-plugins/pi-mailbox`；
  `CHANGELOG.md:82` 「本机 `~/pi-plugins` 下」→「本机 monorepo 检出下」；
  `bin/mailbox-send:3` 「配合 `~/pi-plugins/pi-mailbox`」→「配合本仓 pi-mailbox」；
  `bin/contract-check.mjs:13` 删掉内部计划路径 `.pi/plans/plugin-interface-remediation-20261205/…`（纯注释）。
- `pi-session-integrity/README.md:7` 「npm 上还是 0.4.0」→ **0.3.0**（`npm view pi-session-integrity version` 实测）。
- 4 个 `CHANGELOG.md:5` 各加一条 `## Unreleased` 发布面记录（repository 指向 monorepo / files 白名单复核 / prepublish-scan）。
- **`repository`/`bugs`/`homepage`：4 包原本已指向 `git+https://github.com/xiaquwan1001/pi-plugins.git` + `directory`**，
  本轮只核实、未改（无 archived 仓残留，故 0 行 diff）。**`files` 未收窄**：真实 pack 清单里 4 包都不含
  `test/`、`.pi/`、图片外的内部笔记；`docs/demo.png` 是 `--help` 实机截图（已肉眼核，无本机信息）故保留。

## ③ 验收读数
- gate：`bash .pi/plans/archive-and-design-remediation-20261208/gate.sh --lane publish-prep`
  → `SUMMARY pass=6 fail=0 skip=0` **rc=0**。
- `node scripts/prepublish-scan.mjs` → `SUMMARY block=0 advisory=27 strict=0 => ok` **rc=0**；
  `--json` → 26/18/13/27 文件、block 全 0。
- `npm pack --dry-run -w <pkg>`：wechat 26 / mailbox 18 / si 13 / auto 27 文件，`/home/|.env|node_modules` 命中 **0**。
- `npm test -w pi-mailbox` → `fail 0`（skip 1）；`node pi-mailbox/bin/contract-check.mjs` → `pass=20 fail=0`。
- **阴性控制**（插 `pi-mailbox/README.md` 末行 `/home/xuqianhui/x`）：`node scripts/prepublish-scan.mjs`
  → **rc=1**（`pi-mailbox: README.md: 137: home-abs`）；还原后 → **rc=0**。

## ④ 跨 lane / 风险
- `pi-mailbox/README.md` 与 registry-docs 同文件（他们改 :133 附近，我改 :102），行不重叠但同文件写入需串行。
- advisory 27 条全是 `~/.pi/agent/mailbox|settings.json` 这类默认根，`--strict` 现在是红的（预期）；人工可判项：`pi-wechat-gateway/README.md:111` 的 `docs/demo.png` 不想发图就删那行（当前判为通用图）。
- 发布顺序仍是 L0 的事：`mcp-stdio-server`/`pi-plugin-kit` 先于这 4 包；未动 dist-tags/staged。脚本通用：`node scripts/prepublish-scan.mjs pi-undo` → `block=3` rc=1（`pi-undo/{README:9,54,CHANGELOG:46}` 的 `~/pi-plugins`），归 registry-docs/他 lane。
