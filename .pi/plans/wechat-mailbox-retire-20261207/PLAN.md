# 2026-12-07 网关删 mailbox 投递 + pi-mailbox 名册卫生

## 背景（一句话）

用户问「多少插件还在调 mailbox、哪些该改用 pi 原生注入」，实测结论：运行时写信箱只剩 3 个包，
其中 `pi-wechat-gateway` 的 mailbox 分支已是死路径（线上跑 `queue`），`pi-mailbox` 的 presence 名册
漏了 130 份死 pid 文件。本批只做这两件，不碰 pi-session-follow / pi-session-lock（目标是别人的 TUI 进程，
没有原生 fd 可写，信箱是唯一通道）。

## 已定决策

1. **网关删除 mailbox 投递，不迁移**：`src/mailbox.ts` 整文件删除，`src/deliver.ts` 只剩
   `stateDir/inbox-queue` 一条落点；`deliverInbox` / `writePending` / `drainPending` / `findPidForSlug` /
   `deliveryModeOf` / `drainDelivered` 全部移除。`presence` 只读面留在新文件 `src/presence.ts`，
   只服务 `status.online` 与 `wechat_send pid=`（不参与投递）。
2. **`PI_WECHAT_DELIVER` 退役**：`queue` 静默无感；别的值 stderr 一句「已失效」。systemd 模板删掉那行。
3. **status 载荷**：`delivery:{mode,queue}` → `inbound:{queue, legacyPending}`（后者只列历史遗留，不再写入）。
4. **pi-mailbox 加名册卫生**：`collectPresenceGarbage()` 删死 pid 的 `presence/<pid>.json`，
   判据 = `!isAlive(pid)` **且** mtime 超过 `DEAD_PRESENCE_AGE_MS`(5min)；活 pid（心跳旧也算活）与自己的 pid
   一律不动；由 `drainInbox()` 每轮调用、内部 `PRESENCE_GC_INTERVAL_MS`(60s) 节流。
5. 版本：`pi-wechat-gateway` 0.4.1 → **0.5.0**（破坏性：删模式），`pi-mailbox` 0.6.1 → **0.6.2**。

## 边界（本批不做）

- 不动 `pi-session-follow` / `pi-session-lock` 的写入路径（无原生替代）。
- 不动 `bin/mailbox-send`（外部脚本/跨天 systemd timer 仍要用）。
- `inbox/<pid>/` 空目录积压（实测 1611 个）只记录不处理：保留期 1 天，稳态 = 每天 pi 进程数 × 1 天。

## 验收（`gate.sh`）

```bash
bash .pi/plans/wechat-mailbox-retire-20261207/gate.sh            # 全部
bash .pi/plans/wechat-mailbox-retire-20261207/gate.sh --lane A   # 只静态不变量
```

- A 静态不变量：网关无 mailbox 写入符号、`src/mailbox.ts` 不存在、模板无 `PI_WECHAT_DELIVER`、
  pi-mailbox 有清扫且接在 `drainInbox()` 上、版本号与 `registry.tsv` 一致、README/CHANGELOG 无旧口径残留。
- S 分层自测：两包 `npm test`、根 `typecheck`、`contract-check.mjs`（C1–C18）、两包 `npm pack --dry-run`、
  **名册清扫阴性对照**（`presence-gc-selftest.mjs`：造死件+活件，断言只删死的、活件与自己的名字必留）。
