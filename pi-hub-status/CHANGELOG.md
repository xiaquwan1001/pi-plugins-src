# Changelog

## 0.2.4 — 2026-12-18（内部依赖改 caret 范围）

- 内部依赖改为 caret 范围（`^x.y.z`；仅在内部 API 不兼容变更时抬下限，不再精确 pin）；无代码/行为变化；用例 17 未变。

## 0.2.3 — 2026-12-18（描述/README 刷新）

- 描述/README 刷新（hubConfigDir 口径与依赖）+ hub-client pin 0.1.3；用例 17 未变。

## 0.2.2 — 2026-12-18（capability-converge3 收口）

- configDir 合并到 pi-hub-client#hubConfigDir（新增依赖 pi-hub-client 0.1.2，catalog requires 同步，G5 legacy 清空）；用例 15→17。

## 0.2.1 — 2026-12-18

- README 补「排障（失败看哪里）」章节：唯一输出面 `/hub` 两行、hub 没应答时的可执行提示、地址三层回退与 `listen.json` 损坏/`/v1/health.listen` 行为、3 秒超时与已知限制。无代码/行为变化，用例数未变（15）。

## 0.2.0 — 2026-12-14

- **`./status` 从 `package.json` 的 `exports` 摘掉**（`src/status.ts` 保留给 `/hub` 命令 import）：零消费方
  （本机按需 `pi -e`，只用命令面）。不兼容变更，抬 minor；命令行为无变化。

## 0.1.1 — 2026-12-12

- 纯重发（只读 `/hub` 的行为与 `PI_HUB_*` 层叠无变化）：0.1.0 之后改的 README（`env` 三件套成表、
  「不回应就 `AbortSignal.timeout`」那条注释去掉专有服务名）随本版进入 npm 包。

## 0.1.0 — 2026-12-11（首发 npm）

- `/hub`：只读展示本机 pi-hub 状态（`GET /v1/health`：版本/活会话/真实监听地址/TLS/运行时长/写保护/pi 版本）。
  地址解析与 hub 的 `src/listen.mjs` 同优先级（`PI_HUB_HOST`/`PI_HUB_PORT` > `~/.config/pi-hub/listen.json` > 回环地址 + 默认端口 6768），
  `PI_HUB_CONFIG_DIR` 可覆盖配置目录。
- 冷启动/异常路径：hub 没起、回非 200、`listen.json` 是坏 JSON、端口非法 —— 都只出一条可执行的提示，不抛、不写盘。
- 刻意做薄：一个命令、无工具、无事件钩子、无缓存文件、3 秒超时；配对/重启/会话列表仍归 hub CLI。
- 随包 skill `skills/pi-hub`：入口与判据（部署细节指回 hub 仓库，不复制）。
