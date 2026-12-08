# lane hub-seam（P1-6：hub 投递 ← pi-mailbox 契约）

## ① 边界
- 只动独立仓 `~/pi-hub-suite/pi-hub` 的三个文件：`src/session-owner.mjs`、`package.json`、`test/owner-attach.mjs`。
- 不提交（两仓均无 `git add`）；不碰 `/home/xuqianhui/pi-plugins/**`（本 LANE.md 除外）；不改 hub 其它行为。
- 走**首选**：hub 直接依赖 `pi-mailbox/contract`，不保留第二份根解析/原子写。

## ② 改动（file:line，hub 仓内相对路径）
- `package.json:39`：dependencies 加 `"pi-mailbox": "^0.6.2"`（与 pi-session-integrity 同一「声明发布范围 + 本地 file: 链接」做法）。
- `src/session-owner.mjs:29-33`：`import { mailboxRoot, writeMessage } from "pi-mailbox/contract"` 并 re-export；
  删掉本地 `mailboxRoot()`（原 :243-250，脑内复制的四选一、不展开 `~`）+ 手写原子写（原 :260-285）。
- `src/session-owner.mjs:244-255`：新增 `HUB_MAILBOX_TTL_MS = 10 * 60_000`（注释给理由：读方 4s 轮询 ⇒ 150 次都投不出只可能是 pid 复用）。
- `src/session-owner.mjs:257-281`：`sendMailboxMessage()` 改为薄封装 `writeMessage({pid,text,from:"pi-hub",deliverAs,expiresAt,root,now})`；
  pid/空文本的参数校验保留（原来就抛，早于落盘）。`src/session-owner.mjs:11-15` 头部改口径说明（真源 = pi-mailbox/contract）。
- `test/owner-attach.mjs:401-405`：payload 断言加 `expiresAt` 可解析且 > `ts`；`:408-412` 新增 `mailboxRoot 展开 ~` 用例（三个 env 名 + 默认根）。
- hub 本地 `node_modules/pi-mailbox` 是 `file:` 符号链接到 monorepo 的 0.6.2（`npm i --no-save --no-package-lock`，package.json 未被改写）；
  `node_modules/` 在 .gitignore 内。

## ③ 验收读数
- `gate.sh --lane hub-seam` → **rc=0**，`SUMMARY pass=3 fail=0 skip=1`（S 段 `npm test` SKIP：hub 无 test 脚本）。
- `node test/owner-attach.mjs` → `OWNER-ATTACH: OK (33 passed)`（含新增 2 条）；`npm run check` → 84/84。
- `node test/changelog.mjs` → OK。
- 阴性控制：删掉 payload 的 `expiresAt` 行 ⇒ hub 测试红（`prompt → inbox/...` FAIL），但 gate 仍 PASS（grep 命中注释里的
  `expiresAt`，**gate A 段是文本判据**）；再把文件里全部 `expiresAt` 改名 ⇒ `gate rc=1`。还原后 rc=0、测试 33 passed。
- 行为直读：`sendMailboxMessage({pid:4242,text:"hi"})` 落盘 JSON = `{text,from:"pi-hub",ts,deliverAs,expiresAt}`；
  `mailboxRoot({PI_MAILBOX_DIR:"~/mbox"})` = `$HOME/mbox`。

## ④ 风险
- **发布顺序**：`pi-mailbox@0.6.2` 尚未上 npm（现网最高 0.6.1，且 0.6.1 的 tarball 无 `src/`、无 `exports` ⇒ `pi-mailbox/contract`
  不可解析）。所以 `^0.6.2` 今天在干净机上 `npm install` 会 404；hub 必须先等 pi-mailbox 0.6.2 发布，或同批发。
- `expiresAt` 是行为变化：hub 转发的手机 prompt 超过 10 分钟未投出会被读方扣成 `.expired`（这是本次要的语义，但需写进 CHANGELOG）。
- gate 的 `expiresAt` 判据是 grep，注释即可满足（阴性控制已证明）⇒ 真正守卫是 hub 自带用例；后续若要硬判，gate 应改为
  「跑 owner-attach.mjs 断言 payload 字段」。
- 未做：hub `CHANGELOG.md` 条目（避免与其它 lane 抢同一文件）。
