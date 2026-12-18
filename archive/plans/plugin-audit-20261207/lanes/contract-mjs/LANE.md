# LANE contract-mjs — pi-mailbox 发布面 .ts → .mjs（L0 追加待办）

## 边界

- 只改 `pi-mailbox/**`（contract 相关 + `package.json` + `bin` + `test`）与 contract-check 的 **C1/C3**。
- 不碰根文件、不 commit/stash、不 install（除测试内一次性 `npm pack`/`npm install --prefix /tmp`）、不 bump。
- 与 mailbox lane / gates lane 的既有改动零重叠：`pi-session-follow`、`pi-session-lock` 一字未改。

## 改动（file:line）

- 四个模块 `.ts` → 同名 `.mjs`（纯 JS + JSDoc，函数体/默认值/导出名逐字保留）：
  `src/paths.mjs:1-88`、`src/presence.mjs:1-62`、`src/log.mjs:1-105`、`src/contract.mjs:1-179`。
  保留点：`atomicWriteJson` 的 `mode ?? 0o600` + tmp+rename+fsync 目录（`contract.mjs:47-70`）、
  `writePresenceFile` 的 `0o644`（`:120`）、`rotateLog` 的 `<file>.<pid>` 唯一名 + 清旧 `.1` + 7 天保留
  （`log.mjs:45-71`）、`mailboxRoot` 的 env 优先级与 `~` 展开（`paths.mjs:22-45`）、`CONTRACT_VERSION = 1`。
- 每个模块手写同名 `.d.mts`（types lane 的 `npm run typecheck` 靠它，不新增 `pi-mailbox/tsconfig.json`）：
  `src/paths.d.mts`、`src/presence.d.mts`、`src/log.d.mts`、`src/contract.d.mts`。
- importers：`index.ts:41,44,45,62,66`（+`:26-29` 文件布局注释）、`src/gc.ts:11-13`、`src/delivery.ts:8`。
- `bin/mailbox-send:41` → `../src/contract.mjs`（`:35` 注释同步）。
- `package.json:31` `exports["./contract"]` → `./src/contract.mjs`（`files` 已含 `src`，`.mjs/.d.mts` 都进包）。
- `bin/contract-check.mjs`：`C1` 本体路径 `:159` → `src/contract.mjs`（行为断言 8 例不变）；
  `C3` 扫描面 `:263` `.ts` → `.ts|.mjs`，真源名 `:275-280` → `paths.mjs`（断言口径不变：字面量 1 处、无模块级常量、
  `PI_MAILBOX_DIR` 在 paths）。
- `test/npm-install.test.mjs`（新，1 例）：`npm pack -w pi-mailbox --pack-destination /tmp` →
  `npm install --offline`（失败退化解包 + `.bin` 符号链接）→ 断言 `exports["./contract"] === "./src/contract.mjs"`、
  `src/contract.ts` 不在包里、`node .bin/mailbox-send --list`（临时 `HOME` + `PI_MAILBOX_DIR`）rc=0 且 stderr 无
  `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`，再补一条「装好的 `pi-mailbox/contract` 能 import（
  `mailboxRoot`/`writeMessage` 是 function）」——follow/lock 的库面走的就是这条 exports。
- `contract.md:23,29` 路径名同步；`CHANGELOG.md:28-32` Unreleased 追加一条（只加自己这一条）。

## 验收读数（仓库根）

- `npm test -w pi-mailbox` → tests 49 / pass 49 / fail 0（含新 npm-install 用例）。
- `npm test -w pi-session-follow` → pass 7 / fail 0 / `OVERLAY: OK`。
- `npm test -w pi-session-lock` → `8 ok, 0 skipped(77), 0 failed`（TAKEOVER/ASK/TWO-PROCESS OK）。
- `node pi-mailbox/bin/contract-check.mjs` → rc=0，17 PASS / fail=0（C1、C3 均绿）。
- `bash .pi/plans/plugin-audit-20261207/gate.sh --lane mailbox` → `pass=15 fail=0 skip=0`；
  M8/M9/M10 由红转绿，`pack:pi-mailbox` = 18 files（原 14：+4 `.mjs`，+4 `.d.mts`，−4 `.ts`）。
- 临时 tsconfig（`/tmp/mbtc`，**未写进仓库**）对 `pi-mailbox/index.ts` + `src/*.ts` 跑 strict+NodeNext → 0 error，
  证明 `.d.mts` 覆盖住 TS 消费面。

## 未做与风险

- **未做**：没加 `pi-mailbox/tsconfig.json`（types lane 的地盘）；没跑根 `npm run typecheck`（仓库当前无根 tsconfig）；
  没跑 `--lane all`（gates lane 收口）。
- 风险①：`.d.mts` 与 `.mjs` 的 JSDoc 是两份手工形态，改签名要两侧一起改（各文件头已注明）。
  tsc 遇到同名 `.d.mts` 会跳过该 `.mjs` 的类型检查，所以 `.mjs` 的 JSDoc 不会被机检兜住。
- 风险②：`src/*.mjs` 原来全是未被 git 跟踪的新文件（deleted `.ts` 在 HEAD 里本就不存在），
  提交时必须 `git add pi-mailbox/src`，否则改名丢失。
- 风险③：新用例依赖本机 `npm pack` 与离线缓存；缓存不可用时走 tarball 解包回退（与 wechat 同式），
  两条路径都只断言「安装态能跑」，不依赖网络。
