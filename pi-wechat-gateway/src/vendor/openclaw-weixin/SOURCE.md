# Vendored `@tencent-weixin/openclaw-weixin` (2.4.10)

本目录是腾讯官方微信 iLink 协议包 `@tencent-weixin/openclaw-weixin` **2.4.10** 的**纯协议文件闭包**，
随 `pi-wechat-gateway` 一起发布，使网关不再声明/安装外部 `@tencent-weixin/openclaw-weixin`
（此前它会经 peerDependency 拖入 `openclaw` / `@openclaw/*` / `zod`，安装面数百 MB）。

- 上游：`@tencent-weixin/openclaw-weixin@2.4.10`（npm），MIT，版权归 Tencent（见同目录 `LICENSE`）
- 复制日期：2026-12-19（2026-12-21 补入媒体上传/发送闭包：6 个文件）
- 复制方式：从 4 个入口按相对 `import` 递归追踪，闭包共 **20 个** `dist/src/**/*.js` 文件，
  保留上游相对目录结构（`dist/src/{api,auth,cdn,messaging,media,storage,util}/`）。
  入口：
  - `dist/src/api/api.js`（`notifyStart` / `notifyStop` / `getUpdates` / `getUploadUrl`）
  - `dist/src/messaging/send.js`（`sendMessageWeixin` / 图片/视频/文件发送）
  - `dist/src/messaging/send-media.js`（`sendWeixinMediaFile`：按 MIME 上传 CDN 并发送）
  - `dist/src/auth/login-qr.js`（`startWeixinLoginWithQr` / `waitForWeixinLogin`）

## 文件清单

```
dist/src/api/api.js
dist/src/api/types.js
dist/src/auth/accounts.js
dist/src/auth/login-qr.js
dist/src/auth/pairing.js
dist/src/cdn/aes-ecb.js
dist/src/cdn/cdn-upload.js
dist/src/cdn/cdn-url.js
dist/src/cdn/upload.js
dist/src/media/mime.js
dist/src/messaging/inbound.js
dist/src/messaging/markdown-filter.js
dist/src/messaging/partial-quote.js
dist/src/messaging/quote-store.js
dist/src/messaging/send-media.js
dist/src/messaging/send.js
dist/src/storage/state-dir.js
dist/src/util/logger.js
dist/src/util/random.js
dist/src/util/redact.js
```

## 本地改动（相对上游 2.4.10）

1. **3 个 OpenClaw 宿主依赖改成本地 shim**（仍在 `shims/`，不再 import `openclaw/plugin-sdk/*`）：
   - `dist/src/auth/accounts.js`：`openclaw/plugin-sdk/account-id`、`openclaw/plugin-sdk/config-mutation`
     → `../../../shims/account-id.js`、`../../../shims/config-mutation.js`
   - `dist/src/util/logger.js`：`openclaw/plugin-sdk/temp-path` → `../../shims/temp-path.js`
   - shim 语义：
     - `account-id.js`：等价实现上游 `normalizeAccountId` / `normalizeOptionalAccountId`
       （trim → 小写；合法 `[a-z0-9][a-z0-9_-]{0,63}` 保留；否则非法字符段折成 `-`、去首尾 `-`、截 64；
       不可表示或原型保留名回 `"default"`）。
     - `config-mutation.js`：`mutateConfigFile` **no-op**（闭包里只有登录后的 `triggerWeixinChannelReload`
       调它，用来 bump 宿主的 `channels["openclaw-weixin"].channelConfigUpdatedAt`；独立网关没有 OpenClaw
       宿主配置，不读也不写 `~/.openclaw`）。
     - `temp-path.js`：`resolvePreferredOpenClawTmpDir` 不再返回 `/tmp/openclaw`，改指向本包 state 目录下的
       `openclaw-weixin/logs/`（`<stateDir>/openclaw-weixin/logs/`），供上游 logger 继续写
       `openclaw-YYYY-MM-DD.log`；不再往公共 `/tmp/openclaw` 追加。
2. **stateDir 脱离 `~/.openclaw`**：`dist/src/storage/state-dir.js` 的 `resolveStateDir()` 改为
   `PI_WECHAT_STATE`（去空白）优先，否则 `~/.pi/wechat`（与本网关 `loadConfig()` 同一口径；家目录取
   `HOME` trim 后非空，否则 `os.homedir()`）。因此：
   - `accounts.json` / `accounts/` / `credentials/` / `quote cache` 等落到本包 state 目录下
     （`<stateDir>/openclaw-weixin/`），缺文件时按上游语义返回空（`listIndexedWeixinAccountIds() → []`）；
   - 可选的 `channels["openclaw-weixin"].routeTag/botAgent` 只从显式 `OPENCLAW_CONFIG` 或
     `<stateDir>/openclaw.json` 读取（缺文件/无该节 ⇒ 默认空值：`routeTag` 不发 `SKRouteTag`，
     `botAgent` 用上游默认 `OpenClaw`）；同目录 `pairing.js` 的显式 `OPENCLAW_OAUTH_DIR` 覆盖保留；
   - `openclaw/plugin-sdk` 不再被任何 vendor 文件引用；也不再有 `~/.openclaw` 默认路径。
3. **元数据自持**：`package.json` 保留上游 `ilink_appid: "bot"` 与 `version: "2.4.10"`，供
   `dist/src/api/api.js` 的 `readPackageJsonFromDir()` 读取。于是 wire 行为不变：
   `iLink-App-Id: bot`、`iLink-App-ClientVersion = 0x00MMNNPP`（2.4.10 → `132106`）、
   `base_info.channel_version: "2.4.10"`、`parseWeixinApiJson` 的 uint64 保值与 `ret=-2` 语义均照上游。
4. 其余 20 个文件为上游 2.4.10 逐字节拷贝（未改逻辑）；媒体闭包（cdn/*、media/mime.js、messaging/send-media.js）让出站附件可上传 CDN。

## 升级步骤（换上游版本时）

1. 在临时目录取新版包（例如 `npm pack @tencent-weixin/openclaw-weixin@<ver>` 后解包）；
2. 从 4 个入口（`dist/src/api/api.js`、`dist/src/messaging/send.js`、`dist/src/messaging/send-media.js`、`dist/src/auth/login-qr.js`）
   按**相对 import** 递归复算闭包，确认文件清单与本目录差异（不要漏文件；新增外部依赖必须先处理）；
3. 用新文件覆盖 `dist/src/` 下同名文件并保留相对目录；按上方第 1–3 条重新应用本地改动：
   - 把 `openclaw/plugin-sdk/*` import 改回 `shims/`（若出现新的 plugin-sdk 模块或 `zod` / 其它非 node
     裸 import，停止并先在 `shims/` 补齐等价实现，不要偷偷加回外部依赖）；
   - 重贴 `storage/state-dir.js` 的 `resolveStateDir()` 适配（`PI_WECHAT_STATE` / `~/.pi/wechat`）；
   - 更新 `package.json` 的 `version` 与 `ilink_appid`（取自上游 `package.json`）；
4. 同步 `pi-wechat-gateway/src/vendor-probe.ts` 的 `PINNED_VENDOR_VERSION` 与 `VENDOR_SURFACE`、
   `tests/contracts/contract-check.mjs` C9/C10 的期望版本；
5. 重跑：`npm --prefix pi-wechat-gateway run validate`、`node tests/contracts/contract-check.mjs`、
   `node scripts/check-portability.mjs`、`bash scripts/check-release-face.sh --offline`；并确认
   `package.json` 没有新增外部 openclaw 依赖。
