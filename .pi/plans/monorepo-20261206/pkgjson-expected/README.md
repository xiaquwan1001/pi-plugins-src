# package.json 基线（`A:blob:<pkg>` 的比对对象）

判据：本目录 `<pkg>.json` 与工作树 `<pkg>/package.json` **去掉 `version` 后逐字段相等**（`gate.sh:106-110`）。
发版 bump version 不算漂移；其余任何字段变化（`name`/`files`/`engines`/`dependencies`/`pi`/`repository`/…）都必须
**同步更新这里并写理由**，否则门红。

## 变更记录

| 日期 | 范围 | 理由 |
|---|---|---|
| 2026-12-09 | `pi-agent-handoff`、`pi-session-integrity`、`pi-file-write-guard`、`pi-wechat-gateway` | `dependencies["pi-plugin-kit"]` 0.1.0 → 0.2.0：统一到当前 kit（否则同一 install 并存两份 kit）；四个包都只用旧叶子函数，行为不变 |
| 2026-12-09 | `pi-auto`、`pi-mailbox` | `dependencies["pi-plugin-kit"]` 由 `0.1.0` → `0.2.0`：两个消费方现在都 import `mergeBatch()`（kit 0.2.0 新增导出），pin 旧版会在 npm 安装后 `ERR_MODULE_NOT_FOUND`/缺函数；发布顺序先 kit 0.2.0 |
| 2026-12-09 | `pi-mailbox` | 新增 `dependencies["pi-plugin-kit"]="0.1.0"`：P2 批把批合并规则单点化到 kit 的 `mergeBatch()`（`src/delivery.ts` 直接 import）；此前未声明依赖，发布版会 `ERR_MODULE_NOT_FOUND`（版本不 bump，发布时先 kit 后 mailbox） |
| 2026-12-08 | 全部 9 个有 `.repo` 快照的包 | `repository` / `homepage` / `bugs` 从私有 `pi-plugins` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`（2026-12-08 建，仅源码镜像、无历史）；`pi-wechat-gateway` 另新增 `dependencies["pi-plugin-kit"]="0.1.0"`（状态写委托 kit） |
