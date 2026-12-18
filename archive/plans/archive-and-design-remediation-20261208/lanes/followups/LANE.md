# lane `followups`（IO 部分）— wechat 状态写收口 + web-search 抬版（2026-12-08）

## ① 边界
只写 `pi-wechat-gateway/{src/state-file.ts,test/*,package.json,CHANGELOG.md,README.md}`、`web-search/{package.json,CHANGELOG.md,README.md}`、本文件。
`pi-plugin-kit/**` **最终零改动**（见 ④-1）；未碰 `registry.tsv`/根 `README.md`/`pi-session-integrity/**`（`followups-guard` lane 的地盘）；未 add/commit/publish。

## ② 改动
- `pi-wechat-gateway/src/state-file.ts:31` 自写 tmp+rename → `kit.writeJsonAtomic(file, value, { mode: 0o600 })`；
  第 30 行仍本地 `ensureStateDir`（`fs.mkdirSync(..., mode: 0o700)`，:20）。权限口径不变：目录 0700 / 文件 0600。
  失败仍**抛**（kit 返回 `false`），代价：errno 丢失、错误只带路径（已在文件头与 CHANGELOG 写明）。
- `pi-wechat-gateway/package.json:3` 0.5.0→**0.6.0**、`:46` 新增 `pi-plugin-kit: "0.1.0"`（精确 pin，经 supervisor 裁定选 (a)）。
  `CHANGELOG.md`：`## 0.6.0 — 2026-12-08` 一节；原 `## Unreleased` 归为 `## 0.5.0 — 2026-12-08`（实发内容，补版本号）。
  `README.md` 发布顺序节改成「先发 `pi-plugin-kit` + `mcp-stdio-server`，否则安装态 `Cannot find package`」。
- 用例：`test/state-mode.test.mjs:105` 新例（目录含递归中间层 0700、文件 0600、覆盖写换 inode、4 子进程 ×50 次并发冒烟）；
  `test/npm-install.test.mjs:67` 工作区依赖白名单加 `pi-plugin-kit`（原断言把它当唯一内部依赖）。
- `web-search/package.json:3` 0.3.1→**0.3.2**（依赖不动：`jiti` + 精确 `mcp-stdio-server@0.1.0`）；`CHANGELOG.md` 新节
  `## 0.3.2 — 2026-12-08`（抬版重发原因 + jiti 只为 MCP/bin 加载 `.ts`）；`README.md` 末句「不发布不 bump」改实话。

## ③ 验收读数
- `bash .../gate.sh --lane followups; echo rc=$?` → 改前 `pass=6 fail=5`（wechat A×2 + web-search A×1 + session-guard A×2）→
  改后 **`SUMMARY pass=11 fail=0 skip=0` rc=0**。wechat 段 3/3 PASS、web-search 段 2/2 PASS、
  S 段 `pi-wechat-gateway`（85 tests / 84 pass / 1 skip=跨包对拍，原先就有）+ `web-search`(45/45) + `pi-session-integrity` + `prepublish-scan` 全绿。
- `prepublish-scan.mjs web-search` → `pi-web-search-local@0.3.2 — 13 文件, block=0`；默认 4 包 `SUMMARY block=0`。
  `npm test -w pi-plugin-kit` 12/12（未改动回归）、`npm test -w pi-wechat-gateway` 84 pass、`npm run typecheck` rc=0。
- 阴性控制（改坏→红→还原→绿，均只跑 `test/state-mode.test.mjs` / 单文件）：
  1. `STATE_FILE_MODE = 0o644` → 6 条红（含新例），还原 7/7 绿。
  2. 删掉 `writeStateJson` 里的 `ensureStateDir` → 新例红 `actual 493 / expected 448`（=0755）⇒ 本地建目录是**载荷**，还原绿。
  3. 退回裸 `fs.writeFileSync` → 新例红「必须是 tmp 写好再 rename 换 inode」，还原绿。
  4. `npm-install.test.mjs` 真跑 pack：**未声明** `pi-plugin-kit` 时红（`Cannot find package`），声明后绿 —— 新依赖的阴性控制。

## ④ 决策与跨 lane
1. 设计取舍（任务书两选项里选**第二个**）：已发布的 `pi-plugin-kit@0.1.0` 只接文件 `mode`、**不接目录 mode** ⇒ 走 `dirMode`
   得再抬 kit 版本 + wechat 改 pin、发布队列多一跳。实测（NC2）证明 kit 建目录会给 0755，故保留本地 0700 mkdir、写文件交 kit
   ⇒ kit 零改动、只 pin 已发布的 0.1.0，权限不退化。
2. registry 同步：我按纪律**未动** `registry.tsv`；收口时复核发现 L0/registry-docs 已同步（`:38` wechat `0.6.0`、
   `:44` web-search `0.3.2`、`:55` kit 消费方清单已加 `pi-wechat-gateway`）。三处与本地 `package.json` 一致，无待办。
   复核：`--lane registry-docs --fast` = `pass=5 fail=1`，唯一红是 `build --check` 的 `drift README.md`（根 README 是 registry.tsv 生成物，归 L0 跑 `build.py`）。
3. 剩余红条归属：本 lane 已无红；session-guard 两条 A 现已 PASS（`followups-guard` lane 已落地拆分），不属我。
4. 风险：`0.6.0` 发布前须保持「先发 `pi-plugin-kit@0.1.0` + `mcp-stdio-server@0.1.0`」；本 lane 未 publish（L0 发）。
   并发用例是**冒烟**，原子性的确定性判据是 inode 断言（NC3 已证）。
