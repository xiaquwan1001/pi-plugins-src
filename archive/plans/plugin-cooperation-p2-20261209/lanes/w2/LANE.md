# lane w2 — S1 批合并单点化 / P2-1 presence 口径 / `.delivering` 放回可观测 / legacy 标注
## 改了什么
- `pi-plugin-kit/index.mjs`：新增纯函数 `export function mergeBatch(items, opts)` —— 同来源合并 + 同 `dedupeKey` 只留最新（先比 `ts`，同刻/解析不出比 `orderOf`）+ 任一条 followUp ⇒ 整批 followUp + 不足两条不包装（`merged:null`）；落选者 `dedupe:<key>` 进 `dropped`。零宿主 import / 零状态 / 不读 env / 不改入参；规则以两消费方现状为准，无新能力。
- `pi-mailbox/src/delivery.ts`：`planDelivery()` 只留信箱字段口径（`orderOf=文件名`、`deliverAsOf=resolveDeliverAs` 含 env 回退）与结果翻译（`files`/`attachments`/`dropped[].file`），合并规则改调 kit；取件/认领/写盘/投递未动。
- `pi-auto/src/kit/wake.ts`：`mergeWakes()` 改调 kit（`isSource:()=>true`、`orderOf=入队下标`），单条原样投不变。
- `pi-mailbox/src/gc.ts`：超期 `.delivering` 放回记 `logs/requeued.log`（`file`/`claimedPid`=inbox 目录名/`ageMs`/`staleMs`），阈值与语义不变。`contract.md`：presence 的 `busy`/`boot` 改「可选（写方总是写）」+ 点明代码判据 `PRESENCE_REQUIRED = pid/cwd/heartbeatAt` + 变更记录一行。`README.md`：合并节与换会话扣件节（gc 的 pi-auto 分支）标 **legacy-only**。
- 用例：`pi-plugin-kit/test/merge-batch.test.mjs` 新增 11 条（空批/单条/非来源/无 key/同 key 同刻/followUp 混批/字面快照/wake 口径/200 批固定种子随机语料性质对拍/纯函数性）；`pi-mailbox/test/presence.test.mjs` 加 1 条 `requeued.log` 读数。两包 CHANGELOG 的 `## Unreleased` 各记一段（不 bump version）。
## 门读数
- `bash …/gate.sh --lane w2` → `SUMMARY pass=7 fail=0 skip=0 fast=0 lane=w2` rc=0。
- `npm test -w pi-plugin-kit` 23/23；`npm test -w pi-mailbox` tests 63 pass 62 fail 0 skipped 1（既有 skip）；`node --test 'pi-auto/test/*.test.mjs'` 93/93；`npx tsc -p tsconfig.json --noEmit` rc=0。
- 差分对拍（一次性脚本，不入仓）：旧 `planDelivery()` 逐字搬运 vs 新实现，固定种子 5000 批 × 2 种 env（含 attachments / dropped 顺序）`deepEqual` 全同；旧 `mergeWakes()` vs 新实现 5000 批全同。
## 阴性控制（做坏必红，已还原）
- mergeBatch 去掉 followUp 传播（`deliverAs:"steer"`）⇒ kit 红 3 条（followUp 混批/字面快照/随机语料）；还原 → 23/23。
- `delivery.ts` 还原成旧实现 ⇒ gate `A:w2 mailbox 与 auto 都调 kit` FAIL（pass=4 fail=1），mailbox 行为用例仍 62/62 绿（单点化由门守、等价性由行为用例守）；还原 → gate 7/7。
- 删掉 gc 放回处的 `logLine` ⇒「放回可观测」用例红；还原 → 62 pass。
## 残留（待父级 / w4 裁定）
1. `pi-mailbox/package.json` **未声明 `pi-plugin-kit` 依赖**（不在本 lane 白名单，未改）：仓内靠 workspace 软链的 `node_modules/pi-plugin-kit` 可跑，但**发布版 pi-mailbox 会 `ERR_MODULE_NOT_FOUND`**。建议 w4 或下次 bump 时补 `"dependencies": {"pi-plugin-kit": "0.1.0"}`（发布顺序先 kit 后 mailbox）。
2. `pi-auto/CHANGELOG.md` 属 w1 边界，`mergeWakes()` 改调 kit 未在 auto CHANGELOG 记一句 —— 需要时由 w1/父级补。
3. 未 bump 版本：`mergeBatch` 是 0.1.0 之下的新增导出，消费包 pin `0.1.0` ⇒ 需先发 kit。
