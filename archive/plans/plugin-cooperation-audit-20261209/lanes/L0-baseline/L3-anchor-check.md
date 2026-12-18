# L0 对 L3 结论的锚点复核（4 条，全部命中）

| L3 主张 | L0 复核命令 | 结果 |
|---|---|---|
| presence 必填字段文档 vs 代码不一致 | `grep -n PRESENCE_REQUIRED pi-mailbox/src/presence.mjs` + `grep -n '`busy`\|`boot`' pi-mailbox/contract.md` | `presence.mjs:20` 只有 `["pid","cwd","heartbeatAt"]`；`contract.md:49-50` 把 `busy`/`boot` 标为 ✅ 必填 ⇒ **不一致成立** |
| 版本三方漂移 | `node -e "…version"`、`grep -n pi-session-integrity registry.tsv`、`npm view <pkg> version` | package 0.5.0 / registry「活跃 0.6.0」/ **npm 0.5.0** ⇒ registry 凭空写了未发布版本；pi-mailbox package 0.7.0 / registry 0.6.2 / **npm 0.7.0** ⇒ registry 落后 |
| `pi-auto/src/contract.ts` 把 units 内部实现整体发布 | `sed -n 1,25p pi-auto/src/contract.ts` | 确认 `export * from ./units/{session/idle,timer/store,bg/store,night}.ts` |
| 批处理规则两份实现 | `pi-auto/src/kit/wake.ts:60-75` vs `pi-mailbox/src/delivery.ts:95-139` | 两处都有「任一条 followUp ⇒ 整批 followUp」+ dedupe；mailbox 侧 dedupe 只对 `from=="pi-auto"`，语义相近但**无对拍门** |
| 注释陈旧路径 | `pi-mailbox/src/delivery.ts:134` | 指向 `pi-auto/src/session/handoff.ts:128`，该文件在 2.0 已不存在（现为 `src/units/session/settle.ts`） |
