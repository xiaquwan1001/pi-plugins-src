# lane lockfollow — §2.5 fork/paseo 归位 + §3.6 follow bin 前置 + §2.8 元数据

## ① 边界（只动这些）
`pi-session-lock/{extensions,lib,core.mjs,package.json,README.md,CHANGELOG.md,test}`、
`pi-session-follow/{fork.js,lib,extensions,test,package.json,README.md,CHANGELOG.md,bin}`。
未碰根 `package.json`/`package-lock.json`/`README.md`/`registry.tsv`/`.github`、未 git add/commit/stash、
未 npm install、未 bump version（两包 version 仍是 0.7.2 / 0.1.2）、未发布。

## ② 改动清单
1. fork+重放迁移（§2.5）
- `pi-session-follow/fork.js:1-59`（新）＝ `pi-session-lock/lib/fork.mjs` 原样搬迁（仅换 header），`forkSessionWithReplay` 名字/行为/返回结构不变。
- 删 `pi-session-lock/lib/fork.mjs`（`git status` 显示 D）。
- `pi-session-follow/package.json:22` `"./fork": "./fork.js"`；`:15` `files` 加 `fork.js`；`:56` test 串加 fork 用例；`:4` 描述改为「follow + fork 都是本包」。
- `pi-session-lock/extensions/session-lock.ts:60` 改 `import { forkSessionWithReplay } from "pi-session-follow/fork"`（`/session-lock-fork` 只派发，`:756` 调用点未动）。
- 单测 `pi-session-lock/test/fork.test.mjs` → `pi-session-follow/test/fork.test.mjs:6`（import 改 `../fork.js`）；`pi-session-lock/test/run.mjs:4` 去掉 `fork`。
2. paseo 抽离（§2.5）
- `pi-session-lock/lib/integrations/paseo.mjs:23,31`（新）＝ `detectPaseo` / `paseoManaged`（原样，无其他 helper 依赖，仅 node:fs）。
- `pi-session-lock/core.mjs:52` `export * from "./lib/integrations/paseo.mjs";`，删除原实现；`CORE_API_VERSION` 仍 **1**（导出面名字/签名不变，只是文件搬迁）。
- `core.mjs:26-28` 头注释指明 paseo 探测是可选集成；`extensions/session-lock.ts` 仍从 `../core.mjs` 取 `paseoManaged`（验证 re-export 生效）。
3. README 口径（§2.5）
- `pi-session-lock/README.md:7-9` 开头「只做锁 + 冲突转交，follow/fork 实现在 pi-session-follow」；`:13-19` 能力表（新增 paseo 可选集成行，fork 行改归 follow）；`:103` 冻结面表加 paseo 两行并写明「文件搬迁不升 CORE_API_VERSION」；`:127` 「paseo 兼容（可选集成）」；`:107,166,182,207` 消费方/测试/安装口径同步。
- `pi-session-follow/README.md:3-14` 开头改为「冲突时怎么继续的两半（follow + fork）都在本包」；`:57-62` 库接口加 `pi-session-follow/fork`；`:67` 说明 lock 只用本包实现；`:73` 不变量按 follow/fork 分别声明；`:82` 测试清单。
4. §3.6 follow bin 前置
- `pi-session-follow/README.md:30-32`：`bin/pi-session-follow` 需 `PATH` 里有 `pi`（`exec pi --no-session "/follow …"`，缺则 `pi: command not found`/127），替代做法是手起 `pi --no-session` 敲 `/follow`。
5. 元数据（§2.8）
- 两包 `repository` 已是 `https://github.com/xiaquwan1001/pi-plugins` + `directory`，`homepage`/`bugs` 同步（lock `package.json:22-30`、follow `:46-54`）；lock `package.json:4` 描述改为「冲突策略交给 pi-session-follow」。
- CHANGELOG 各加 `## Unreleased` 条目：`pi-session-lock/CHANGELOG.md:3-15`、`pi-session-follow/CHANGELOG.md:3-12`。

## ③ 验收读数（仓库根执行）
- `bash .pi/plans/plugin-audit-20261207/gate.sh --lane lockfollow` → **rc=0**，`SUMMARY pass=10 fail=0 skip=0`；
  L1/L2/L3/L5 全 PASS，L4 命中 `pi-session-lock/lib/integrations/paseo.mjs`，L6 命中 `README.md:7` `本包**只做锁 + 冲突转交**`。
- `npm test -w pi-session-lock` → `pi-session-lock test: 8 ok, 0 skipped(77), 0 failed`（paseo/yield/takeover/ask/two-process e2e 真跑；ASK 用例证明 `/session-lock-fork` 经 `pi-session-follow/fork` 仍能落新会话）。
- `npm test -w pi-session-follow` → `FOLLOW: OK` + fork `ℹ tests 7 / pass 7 / fail 0` + `OVERLAY: OK`。
- `npm pack --dry-run -w pi-session-lock` → `total files: 7`（含 `lib/integrations/paseo.mjs 1.9kB`，无 lib/fork）。
- `npm pack --dry-run -w pi-session-follow` → `total files: 12`（含 `fork.js 2.8kB`）。
- 顺带回归（不属本 lane 但受影响的契约面）：`node pi-mailbox/bin/contract-check.mjs` → `SUMMARY pass=17 fail=0`。

## ④ 未做 / 风险 / 跨 lane
- **跨 lane（gates）**：根 `README.md:66`、`sessions.md:111`、`archive/README.md:69,73` 仍写「fork+重放 `pi-session-lock/lib/fork.mjs`」——文件已不存在，需 gates lane 在刷新 README/registry/残留清理时改口径（我没碰根文件与 archive/）。
- **未做**：`pi-session-lock/package.json` 里 `keywords` 保留 `paseo`（仍是支持的集成，只是可选）；`dependencies.pi-session-follow` 仍是 `^0.1.0`（未 bump version，`./fork` 出口已在 0.1.2 落地，`^0.1.0` 覆盖 0.1.2；发布 follow 新版本时由 L0 决定是否收窄）。
- 风险：`export *` 让 `core.mjs` 的导出面多了一层间接，若未来 paseo.mjs 与 core 出现同名导出会静默遮蔽（当前无同名，core 已无 paseo 实现）。
- 风险：fork 单测迁包后，lock 的 e2e（`ask`/`auto-fork`）依赖 workspace 内 `pi-session-follow` 解析；跨包发布顺序是 follow 先发、lock 后发。
- 纪律：全程只读/只跑单包测试与 pack dry-run，未改他人文件、未 stage 任何文件（曾误用 `git mv` 产生一次 staged rename，已 `git restore --staged` 复位，现 `git diff --cached` 为空）。
