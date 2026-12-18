# package.json 基线更新理由（A:blob:* 门）

门：`bash .pi/plans/monorepo-20261206/gate.sh --fast` 的 `A:blob:<pkg>` ——「package.json 除 version
外与基线一致」，防的是发布面字段（name/files/exports/engines/deps/pi）在没人注意时漂。

**2026-12-13** 一次性回填 5 个包的基线（这些漂移是 12 月各次发版各自带上的，当时没人同步基线，
不是本轮新引入）。逐项核对后确认全部是**已发布内容**，故按当前 `package.json` 重写基线：

| 包 | 漂移字段 | 实际改动 | 依据 |
|---|---|---|---|
| pi-agent-handoff | `dependencies` | `pi-plugin-kit` 0.3.0 → 0.6.1 | 12 月 kit repin，已随版本发出 |
| pi-mailbox | `dependencies` / `exports` | kit 0.3.0 → 0.6.1；新增 `./addressing` 出口（`src/addressing.mjs`） | 0.10.x 的「读方单一入口」已发布 |
| web-search | `dependencies` | kit 0.3.0 → 0.6.1、`mcp-stdio-server` 0.2.2 → 0.2.3 | 0.3.x repin |
| pi-wechat-gateway | `dependencies` / `files` / `keywords` / `pi` | kit 与 mcp-stdio repin；`files` 加 `skills`、`keywords` 加 `pi-package`、新增 `pi.skills` | 0.8.x 带 skills 发布 |
| pi-file-write-guard | `dependencies` / `description` | kit repin；description 措辞改写 | 随包 README 同批改的文案 |

判据说明：这 5 项都能在各自包目录的 `CHANGELOG.md` 里逐条对上；`version` 字段不参与比较（发版必然变）。
以后再发版请顺手更新对应基线，并在本文件追加一行 —— 否则门会红，而红的语义正是「有人在动发布面」。

**2026-12-14** 回填 2 个包的基线（漂移来自同日「API 面收窄」批，当时只改了 package.json 没同步基线）：

| 包 | 漂移字段 | 实际改动 | 依据 |
|---|---|---|---|
| pi-agent-handoff | `exports` | 摘掉 `./handoff-api`（零消费方） | `docs/ownership.md`「2026-12-14 摘掉的出口」+ 其 CHANGELOG |
| web-search | `exports` | 摘掉 `./tools`（零消费方） | 同上 |
