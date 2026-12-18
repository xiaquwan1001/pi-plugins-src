# l6 — pi-wechat-gateway 权限与崩溃兜底（REPORT §2.7 / §2.8）
## 改了什么 / 为什么
- 新增 `src/state-file.ts`：`ensureStateDir()`(0700) + `writeStateJson()`(tmp+rename, 0600)。状态/队列 JSON 含完整聊天正文，裸 `writeFileSync` 走 0666&~umask（常见 0644）＝同机其它用户可读。
- 替换 11 处裸 `writeFileSync`：queue(2)/gateway(2)/deliver(1)/mailbox(2)/login-worker(3)/ops(1)，另删 `login.ts` 无人调用的 `writeJson`；目录 mkdir 带 0700：stateDir、outbox/working/sent/failed/pending/inbox-queue(+read)、inbox/<pid>。
- **pi-mailbox 跨进程契约未动**（文件名形状与 text/from/ts/expiresAt），用例显式锁。
- `main.ts`：`installCrashHandlers()` 两个 handler → `fs.writeSync(2)` 记一行 JSON 后 `exit(1)`（不吞不忽略），在 `invokedDirectly` 分支装。
- `systemd/…service`：`Restart=always`、`StartLimitBurst=10`，注释写明「单通道：停 = 全仓收不到」。
- 用例：`test/state-mode.test.mjs`(7)、`test/crash.test.mjs`(5)。改坏验证：去掉 `{mode}` ⇒ 6 红；去掉 `exit(1)` ⇒ 2 红；两处都有阴性对照。
## gate：`timeout -k 5 600 npm run validate` ⇒ 退出码 0（原输出尾巴 3 行）
```
ℹ tests 85 / ℹ pass 85 / ℹ fail 0
check ok
import smoke ok
```
## commit
`92342fd fix(l6): 状态/队列 JSON 统一 0600 + 目录 0700，补进程级崩溃兜底与 systemd 自愈`（ahead 1，工作区干净）
## 未决项
- 已有 0755 老 stateDir、0644 老状态文件不会被就地 chmod（helper 只对新建生效）；收边需人定是否加一次性迁移。
- `gateway.log`（文本日志）仍 0644，靠 stateDir 0700 保护，本轮未改。
- unit 只改仓内文件，未 daemon-reload／未重装到 `~/.config/systemd/user`（禁动线上服务）。
