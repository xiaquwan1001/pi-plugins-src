# package.json 基线（`A:blob:<pkg>` 的比对对象）

判据：本目录 `<pkg>.json` 与工作树 `<pkg>/package.json` **去掉 `version` 后逐字段相等**（`gate.sh:106-110`）。
发版 bump version 不算漂移；其余任何字段变化（`name`/`files`/`engines`/`dependencies`/`pi`/`repository`/…）都必须
**同步更新这里并写理由**，否则门红。

## 变更记录

| 日期 | 范围 | 理由 |
|---|---|---|
| 2026-12-10（notify tag 批，kit 0.3.0） | pi-agent-handoff、pi-auto、pi-file-write-guard、pi-mailbox、pi-wechat-gateway | `dependencies["pi-plugin-kit"]` 0.2.1 → **0.3.0**：kit 0.3.0 新增 `notifyTag`/`parseNotifyTag`/`tagMessage`（消息来源标签）与 `mergeBatch()` 的新抬头，六个消费方都在运行期调用；pin 旧版会在 npm 安装后缺函数。同时 `pi-agent-handoff` 补 `exports["./handoff-api"]`（0.6.0 起就有，基线此前漏跟），`pi-auto` 的 `exports` 增加 `./contract` 对齐同批。发布顺序：先 kit 0.3.0，再四个消费包。 |
| 2026-12-09（cli-r2 批，pi-mailbox 0.7.4） | `pi-mailbox` | 新增 `peerDependenciesMeta["@earendil-works/pi-coding-agent"].optional = true`：宿主 pi 自带该包、消费方只 import `./contract`，标 optional 后 npm 7+ 不再把整棵 `pi-coding-agent`（125 包 / 171 MB）自动装进消费者（实测 125 → 4 包）。无代码变化，只改安装面。 |
| 2026-12-09（第 8 轮，发布面清理批） | context-meter、pi-agent-handoff、pi-auto、pi-file-write-guard、pi-mailbox、pi-session-integrity、pi-wechat-gateway、web-search | ① `homepage`/`bugs` 从私有开发仓 `pi-plugins` 改指公开源码快照 `pi-plugins-src`（npm 页面上那两条链接此前对读者是 404）；② 全部 kit 消费方 `dependencies["pi-plugin-kit"]` 0.2.0 → **0.2.1**、wechat/web-search 的 `dependencies["mcp-stdio-server"]` 0.2.0 → **0.2.1**（同批发版，避免同一 install 并存两份）；③ `web-search` 补 `keywords`（原为空）与 `author`、`description` 重写（补 Firefox 兜底与 keyring 凭据来源）；④ `pi-plugin-kit` / `pi-file-write-guard` 的 `description` 补上已发布能力（mergeBatch / 原子写、bash 变异告警）。行为均未变。 |
| 2026-12-09（第 7 轮，发版批） | `web-search`、`pi-wechat-gateway` | `dependencies["mcp-stdio-server"]` `0.1.0` → `0.2.0`：0.2.0 才实现 `notifications/cancelled`（在途请求 `AbortController`），两个消费方都经骨架的 `serveStdio` 拿 `io.signal`，pin 旧版等于取消能力不存在 |
| 2026-12-09（第 7 轮） | `pi-agent-handoff`、`context-meter` | `peerDependencies["@earendil-works/pi-coding-agent"]` `>=1.0.0` → `>=1.8.0`：两个包都用了 1.8.0 才有的宿主 API（handoff 的换会话提示读上游 `sessionSwitch`；context meter 的底栏阈值标记），旧下限会让装在 1.7 上的用户拿到运行期报错 |
| 2026-12-09（第 7 轮） | `web-search` | 三处发布面收口：`files` 加 `CHANGELOG.md`（tarball 原来不带变更记录）、新增 `dependencies["pi-plugin-kit"]="0.2.0"`（`agentDir()` 改从 kit 取，不再自带副本）、`engines.node` `>=22.18.0` → `>=22.19.0` 与其余包对齐；同时删掉从未 import 过的 `@earendil-works/pi-ai` peer（含 `peerDependenciesMeta` 里的 optional 条目） |
| 2026-12-09 | `pi-agent-handoff`、`pi-session-integrity`、`pi-file-write-guard`、`pi-wechat-gateway` | `dependencies["pi-plugin-kit"]` 0.1.0 → 0.2.0：统一到当前 kit（否则同一 install 并存两份 kit）；四个包都只用旧叶子函数，行为不变 |
| 2026-12-09 | `pi-auto`、`pi-mailbox` | `dependencies["pi-plugin-kit"]` 由 `0.1.0` → `0.2.0`：两个消费方现在都 import `mergeBatch()`（kit 0.2.0 新增导出），pin 旧版会在 npm 安装后 `ERR_MODULE_NOT_FOUND`/缺函数；发布顺序先 kit 0.2.0 |
| 2026-12-09 | `pi-mailbox` | 新增 `dependencies["pi-plugin-kit"]="0.1.0"`：P2 批把批合并规则单点化到 kit 的 `mergeBatch()`（`src/delivery.ts` 直接 import）；此前未声明依赖，发布版会 `ERR_MODULE_NOT_FOUND`（版本不 bump，发布时先 kit 后 mailbox） |
| 2026-12-08 | 全部 9 个有 `.repo` 快照的包 | `repository` / `homepage` / `bugs` 从私有 `pi-plugins` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`（2026-12-08 建，仅源码镜像、无历史）；`pi-wechat-gateway` 另新增 `dependencies["pi-plugin-kit"]="0.1.0"`（状态写委托 kit）。**更正（2026-12-09）**：当次实际只改了 `repository`，`homepage`/`bugs` 仍指私有仓，本轮已补齐 |
