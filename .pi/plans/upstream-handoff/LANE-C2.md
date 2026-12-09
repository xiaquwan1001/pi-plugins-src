## 发布卫生清单

口径：审计**已发布 tarball**（`registry.npmjs.org/<pkg>` → `dist.tarball` → 解包到 `/tmp/c2audit/<pkg>/package` → 逐文件 grep），不是本地工作区。取数时间 2026-12-08，全部 latest 版本；仅 `pi-nightly` 无 tarball（见「口径说明」）。「示例OK」= 命中但语义上是文档示例/占位符/合法回环监听，不算脏。

| 包 | 文件数/解包KB | 硬编码本机路径 | 内网IP/localhost | 凭据类 | 个人邮箱 | 构建残留 | 判定(干净/需修) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `mcp-stdio-server` | 4 / 12 | 0 | 0 | 0 | 无 | 无 | 干净 |
| `pi-agent-handoff` | 7 / 52 | 0（`/tmp/proj-A` 仅 CHANGELOG 描述） | 0 | 0 | 无 | 无 | 干净 |
| `pi-auto-unattended` | 27 / 174 | 0 | 0 | 0 | 无 | 无（`audit.log` 为运行时状态） | 干净 |
| `pi-context-readout` | 5 / 21 | 0（`/tmp/cm.log` 示例OK） | 0 | 0 | 无 | 无 | 干净 |
| `pi-fabric-resume` | 16 / 4241 | 0（`/tmp/pf-src` 示例OK） | 0 | 0 | 无 | `overlay/dist.tar.gz` 3.7MB 预构建载荷（有意） | 干净 |
| `pi-file-write-guard` | 13 / 76 | 1（`/home/u` 示例OK） | 0 | 0 | 无（LICENSE 内 `xuqianhui` = 版权人） | 无 | 干净 |
| `pi-hub-server` | 48 / 710 | 0 | **13 真名/真IP** | 0（Bearer/secret 全为占位） | 无 | 无 | **需修** |
| `pi-mailbox` | 18 / 143 | 0（`/tmp/mbx-*` 测试夹具） | 0 | 0 | 无 | 无 | 干净 |
| `pi-model-speed` | 14 / 223 | 3（`/home/me` 示例OK） | 0 | 0 | 无 | `tests/` 6 个 .mjs 进包（P2） | 干净 |
| `pi-plugin-kit` | 5 / 12 | 0 | 0 | 0 | 无 | 无 | 干净 |
| `pi-session-integrity` | 13 / 115 | 2（`/tmp/pi-session-integrity-debug.log` 默认值，示例OK） | 0 | 0 | 无 | 无 | 干净 |
| `pi-sessions-index` **RETIRED** | 6 / 32 | **8 真实家目录** | 0 | 0 | 无 | 无 | **需修(退役)** |
| `pi-undo-stack` | 5 / 15 | 0 | 0 | 0 | 无 | 无 | 干净 |
| `pi-web-search-local` | 13 / 124 | 0 | 3（`127.0.0.1` 回环监听，示例OK） | 0（`Bearer <token>` 占位） | 无 | 无 | 干净 |
| `pi-wechat-assistant-plus` | 13 / 46 | 0 | 0 | 0 | 无（`author: xuqianhui` 非邮箱） | 无 | 干净 |
| `pi-wechat-gateway` | 26 / 200 | 1（`/home/<you>` 示例OK） | 3（`127.0.0.1:<端口>` 占位） | 0 | 无 | 无 | 干净 |

## 命中明细

零命中（21 个解包目录全量 grep，含 16 张在售 tarball）：`sk-[A-Za-z0-9]{16,}`=0、`gh[ps]_[A-Za-z0-9]{20,}`=0、`_authToken`=0、`npm_[A-Za-z0-9]{20,}`=0、`.pi/agent/state`=0、`tsconfig.tsbuildinfo`=0；tarball 内无 `.git/`、无 `node_modules/`、无 `*.log`/`*.bak`/`*.orig`/`.env`/`.DS_Store`。个人邮箱 `xuqianhui1001@outlook.com` 未出现在任何 tarball（仓库 URL 只有作者句柄 `git@github.com:xiaquwan1001/...`，非邮箱）。

真命中（需修）：

1. **P1** `pi-hub-server:README.md:313` — `"publicEntry": { "url": "https://xuqianhui.tail7a2807.ts.net", ...}` 真实 Tailscale tailnet 节点名（个人公网入口）进 README 示例。
2. **P1** `pi-hub-server:src/public-url.mjs:36,38` — 源码注释写死同一真名：`#     - https://xuqianhui.tail7a2807.ts.net` / `https://xuqianhui.tail7a2807.ts.net (Funnel on)`。
3. **P2** `pi-hub-server:CHANGELOG.md:67` — `` `公网 HTTPS  https://xuqianhui.tail7a2807.ts.net` `` 又一次暴露同一入口。
4. **P1** `pi-hub-server:README.md:300` — `{ "mode": "lan", "url": "http://192.168.42.97:6768", ... }` 真实局域网 IP（其余同段 `192.168.7.9`/`192.168.x.x` 属示例）。
5. **P2** `pi-hub-server:docs/FIRST-RUN.md:27` — `局域网  http://192.168.42.97:6768` 同一真 IP 复制进首跑文档。
6. **P2** `pi-sessions-index:README.md:51` — 旧家目录 `/home/xuqianhui1001` 已改名为 `/home/xuqianhui`（969 个会话）；真用户名 + 真实会话量。
7. **P2** `pi-sessions-index:build-index.py:128` — 注释 `--home-xuqianhui-lobcorp-remake-- → /home/xuqianhui/lobcorp-remake`，真项目名。
8. **P2** `pi-sessions-index:build-index.py:273,277` — `alt = row["cwd"].replace("/home/xuqianhui1001", "/home/xuqianhui", 1)`，硬编码迁移映射（非通用逻辑）。
9. **P2** `pi-model-speed` — `tests/` 6 个 `*.test.mjs` 随包发布（`files` 含 `tests`）；测试里 `/home/me/...` 是示例OK，但测试文件出包不必要。

示例OK（记录在案，不修）：

- `pi-wechat-gateway:README.md:106` `"PI_WECHAT_STATE": "/home/<you>/.pi/wechat"` 占位符；`systemd/pi-wechat-gateway.service:13-15` `http://127.0.0.1:<端口>` + `no_proxy=localhost,127.0.0.1,::1`。
- `pi-file-write-guard:src/glob.ts:6` `/home/u/.cache/x/generated/a.ts` 注释示例；`LICENSE:3` `Copyright (c) 2026 xuqianhui` 版权人姓名。
- `pi-model-speed:README.md:140-141` `/home/me/bin/model-probe.sh`、`/home/me/.cache/model-probe.json`；`tests/sessions.test.mjs:20` `/home/me/.pi/agent/sessions/x/...`。
- `pi-hub-server:web/index.html:155` `placeholder="/home/me/project"`、`web/model.js:254,266` `/home/<user>` `/Users/<user>` 识别规则、`src/server.mjs:1793` `/home/x/foo` 路由注释、`src/net-allow.mjs:15-17` RFC1918 网段白名单（功能常量）。
- `pi-web-search-local:bin/browserfetch.mjs:90,110,176` `server.listen(0,"127.0.0.1")` 与 `NO_PROXY` 默认值；`README.md:238-276` `Bearer <token>` 占位。
- `pi-session-integrity:extensions/session-guard.ts:189` `/tmp/pi-session-integrity-debug.log`（debug 开关默认值）；`pi-mailbox:bin/contract-check.mjs:193-195` `/tmp/mbx-*` 测试夹具；`pi-context-readout:README.md:71` `/tmp/cm.log`。

## 修复建议

- `pi-hub-server`：README.md:300/313、docs/FIRST-RUN.md:27、CHANGELOG.md:67、src/public-url.mjs:36,38 里的 `xuqianhui.tail7a2807.ts.net` 与 `192.168.42.97` 统一替换为占位（`https://<节点名>.<tailnet>.ts.net`、`http://192.168.x.x:6768`）；同仓 `systemd/pi-hub.service:34` 已有占位写法，照抄即可。
- `pi-sessions-index`：已 RETIRED，先按 `~/.pi/agent/rules/publish-ci.md`「先 unpublish」下架；若不便 unpublish，至少把 `README.md:51` 改成「旧家目录 → 新家目录（示例）」、`build-index.py:273,277` 的 `replace("/home/xuqianhui1001", ...)` 改为读 `$HOME` 或 env `SESSIDX_LEGACY_HOME`，128 行注释去掉真项目名。
- `pi-model-speed`：`package.json` 的 `files` 去掉 `tests`（或改 `"!tests"`），测试留在仓里即可。
- `pi-fabric-resume`：`overlay/dist.tar.gz` 3.7MB 是有意载荷，建议在 README 里点明来源与校验方式（`overlay/manifest.json` 已有 hash），避免被误判为构建残留。
- 其余 12 包：无需修改；建议把本次 grep 模式固化成 `scripts/privacy-scan.sh`，接到发布前闸门（`scripts/export-public-snapshot.sh` 已有隐私扫描，复用它扫 `npm pack` 产物）。

## 口径说明

- `pi-nightly`：`time.unpublished = 2026-12-08T09:40:40Z`，全部版本已 unpublish，registry 只剩空文档，无 tarball → 不在售、不列行。
- `pi-fabric-agent-echo`、`pi-fabric-hardening`：已被网页删除，registry 404 → 不在售、不列行。
- `pi-reload-queue`：本地有源码但从未发布，不在售。

主表即按此口径只列**在售 16 个**包的实测结果。
