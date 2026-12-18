# LANE — mailbox（审计 §2.2 / §2.4 / §2.9 / §3.2）

## ① 边界
只改：`pi-mailbox/**`、`pi-session-follow/lib/mailbox.js`、`pi-session-follow/package.json`、
`pi-session-lock/core.mjs`（`mailboxRoot`/`readPresence` 段）、`pi-session-lock/package.json`（依赖/元数据）、
`pi-mailbox/bin/contract-check.mjs` 的 C1/C3。未碰 pi-wechat-gateway（保持独立实现，由 C1 对拍）、根文件、其他 lane 的文件。
未 `git add/commit/stash`、未 `npm install`、未 bump 版本、未发布。

## ② 改动清单
- **拆文件**（§2.4，`index.ts` 780 → 253 行，逻辑落到 `src/`）：
  `src/paths.ts:16/29/39`（`expandHomeTilde`/`mailboxRoot`/`presenceDir`+`inboxRoot`/`logsDir`/`ensureDirs`，全是函数、调用点现取 env）、
  `src/presence.ts:29/39`（`readPresence`/`pidAlive`/`PRESENCE_REQUIRED`）、
  `src/delivery.ts:59/83/177`（`resolveDeliverAs`/`planDelivery`/`drainInbox(deps)`，不再 import pi）、
  `src/gc.ts:38/117/163`（`collectInboxGarbage`/`dropStaleHandoffs`/`isHandoffFromBeforeReplacement`）、
  `src/log.ts:23/66`（`rotateLog`/`logLine`）、`src/contract.ts:27/36/73/104/135`（`CONTRACT_VERSION`/`atomicWriteJson`/
  `writePresenceFile`/`writeMessage`/`selfCheckMailbox`）。
  `index.ts:60-81` 只留扩展装配并 re-export 全部老名（`CONTRACT_VERSION`/`planDelivery`/`collectInboxGarbage`…）。
- **契约出口**（§2.2）：`pi-mailbox/package.json:29-32` 加 `exports`（`"."`→`index.ts`，`"./contract"`→`src/contract.ts`）、`files` 加 `src`。
- **复用**：`pi-session-follow/lib/mailbox.js:19` 从 `pi-mailbox/contract` import 并 re-export（投递走 `writeMessage`）；
  `pi-session-lock/core.mjs:32` 同（`mailboxRoot` 原样转出，`readPresence(pid, opts)` 包一层保住冻结签名）；
  两者 `package.json` 加 `"pi-mailbox": "^0.6.1"`；`pi-mailbox/src/contract.ts:36` 的 `atomicWriteJson`（tmp+rename+fsync 目录）
  是三处唯一写盘实现。
- **bin 改 Node**（§2.9）：`pi-mailbox/bin/mailbox-send:1` 起（参数/输出/`--list`/`--pid`/`--follow-up`/`-n` 全保留；
  退出码 0/2/3/4 = 成功/用法/无匹配会话/写不进去）；删 `bin/__pycache__` 与 `files` 里的 `!bin/__pycache__`。
- **轮转原子**（§3.2）：`pi-mailbox/src/log.ts:32` `rename(file, file+"."+pid)`，再清旧 `.1`、按 7 天保留期清历史 `<log>.<pid>`。
- **其他**：`contract.md:22-32/113-129` 口径改成 Node/contract（原写 Python）；CHANGELOG 三份加 `## Unreleased`；
  `package.json` 元数据 `repository` 改 https monorepo + `directory`（follow/lock，另加 pi-mailbox 自身）。
- **contract-check**：`C1` 改「`pi-mailbox/src/contract.ts` 本体 + lock/follow 两个**转出** + wechat 独立」四方行为同式，
  并断言转出真的 `from "pi-mailbox/contract"`（`bin/contract-check.mjs:158/166`）；`C3` 判定面随拆文件扩到
  `index.ts + src/`（默认根字面量 1 处 + 无模块级目录常量 + `PI_MAILBOX_DIR` 在 paths.ts，`:249`）。
- **测试**：`test/contract.test.mjs:121`「import 之后再设 `PI_MAILBOX_DIR` 仍生效」；`:211`「轮转原子：不覆盖 `.1`/别人的
  `<log>.<pid>`，小文件不动，过期历史被清」；写方#1 从 `python3` 改 `process.execPath`（`:122-125`）。

## ③ 验收读数（仓库根）
$ npm test -w pi-mailbox          → tests 47 / pass 47 / fail 0     （原 45 + 新增 2）
$ npm test -w pi-session-follow   → FOLLOW: OK  OVERLAY: OK
$ npm test -w pi-session-lock     → pass 7 fail 0；TWO-PROCESS: OK；9 ok, 0 skipped, 0 failed
$ node pi-mailbox/bin/contract-check.mjs → SUMMARY pass=17 fail=0
$ npm pack --dry-run -w pi-mailbox → total files: 14（含 src/*.ts，无 __pycache__）
$ bash .pi/plans/plugin-audit-20261207/gate.sh --lane mailbox
  PASS M1-contract出口 / M2-bin是node / M3-无pycache / M4-无import时固化根 / M5-follow复用契约 /
       M6-lock复用契约 / M7-日志轮转原子 / test:pi-mailbox / test:pi-session-follow / test:pi-session-lock / pack:pi-mailbox
  SUMMARY pass=11 fail=0 skip=0 lane=mailbox      → rc=0
$ node_modules/.bin/tsc --noEmit --strict --target es2022 --module nodenext --allowImportingTsExtensions \
    --skipLibCheck --types node pi-mailbox/{index,src/*}.ts → 无输出（顺手修掉拆文件后暴露的 merged.deliverAs 类型错误）

## ④ 未做 / 风险 / 跨 lane
1. **依赖版本口径已上报并获批**：任务原写 `"pi-mailbox": "^0.7.0"`，但 pi-mailbox 仍是 0.6.1 且本批不 bump ⇒ workspace 解析会去
   registry 拉未发布的 0.7.0（`npm install --package-lock-only` 必红）。supervisor 选 A：写 `"^0.6.1"`。
   `package-lock.json` 仍无这两个新依赖边，**gates lane 需跑一次 `npm install --package-lock-only`**（G6 会验）。
2. **npm 安装后 `pi-mailbox/contract` 有类型剥离限制**：Node 22.19 拒绝剥离 `node_modules/**` 下的 `.ts`
   （本仓 workspace 用软链 → realpath 在 node_modules 外，正常；`pi-mailbox` 从 npm 装进别人的 `node_modules` 时
   `import "pi-mailbox/contract"` 会 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`）。发布前需给 contract 出 `.mjs`（或
   `exports` 指向构建产物），本批不做 —— 与 web-search §2.1 是同一个上游限制。
3. **超出条目的一处**：§2.8 里 pi-mailbox 自身的 `repository` 顺手改了（同一文件、同一条审计项、否则无人认领）；README 只确认
   无 python 文案，未逐字复核 CLI 段。reviewer 若判超出，回退 package.json 的 repository/homepage/bugs 4 行即可。
4. **并发写同一文件**：`pi-session-{lock,follow}/{package.json,CHANGELOG.md}` 也属 lockfollow lane；写入后已复验仍在
   （`grep pi-mailbox` 命中 + `## Unreleased` 计数=1）。若其后被覆盖，按第②节重放这两处 diff。
5. 轮转保留期（7 天）是新常量，无历史数据对拍；命名从 `<log>.1` 变 `<log>.<pid>`，排障按前缀 `ls`。
