# package.json 基线（`A:blob:<pkg>` 的比对对象）

判据：本目录 `<pkg>.json` 与工作树 `<pkg>/package.json` **去掉 `version` 后逐字段相等**（`gate.sh:106-110`）。
发版 bump version 不算漂移；其余任何字段变化（`name`/`files`/`engines`/`dependencies`/`pi`/`repository`/…）都必须
**同步更新这里并写理由**，否则门红。

## 变更记录

| 日期 | 范围 | 理由 |
|---|---|---|
| 2026-12-08 | 全部 9 个有 `.repo` 快照的包 | `repository` / `homepage` / `bugs` 从私有 `pi-plugins` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`（2026-12-08 建，仅源码镜像、无历史）；`pi-wechat-gateway` 另新增 `dependencies["pi-plugin-kit"]="0.1.0"`（状态写委托 kit） |
