# LANE B — pi-auto marker（`off + next`）交付报告

commit：`17b5eb5 feat(auto): auto_switch off 带 next = 收工但留下下一批（接手意图 marker）`
版本：`pi-auto-unattended` 3.1.2 → **3.1.3**（未发 npm、未动 `pi-plugins/registry.tsv`）

## 1. 改了哪些文件

| 文件 | 改动 |
|---|---|
| `pi-auto/src/units/session/marker.ts`（新） | write / clear / list 的唯一落点：`writeNextMarker` / `clearNextMarker` / `listNextMarkers` |
| `pi-auto/src/kit/paths.ts` | 抽 `cwdTag(cwd)`（sha256 前 8 位）并把 `bootConsumedRoot` 改成复用它；新增 `nextMarkerRoot()` / `nextMarkerPath(cwd)` |
| `pi-auto/src/units/session/switch.ts` | `off` 增 `next`/`todo`/`human`：`next` 非空才写 marker；工具描述 + `promptGuidelines` 补「收工但有下一批 → `off` 带 `next`；真做完才裸 `off`」；`handoff` 成功后 `clearNextMarker` |
| `pi-auto/src/units/session/runtime.ts` | `setKeepAlive(enabled)` 里 `clearNextMarker(cwd)`（`auto_switch on` 与 `/auto on` 同一处，避免只钉一条入口） |
| `pi-auto/test/next-marker.test.mjs`（新） | 7 条用例 |
| `pi-auto/CHANGELOG.md` / `pi-auto/README.md` / `pi-auto/package.json` | 3.1.3 段（写明「进程退出后没人接手」的动机）/ 工具表补一句 / 版本号 |

## 2. 契约核对（PLAN §1.1）—— **是，逐字一致**

- 目录：`autoRoot()/next/` = `$PI_AUTO_AGENT_STATE/next/`，缺省 `~/.pi/agent/state/auto/next/`。
- 文件名：`<cwd sha256 前 8 位>.json`（pi-auto 自己决定；消费方只 glob `next/*.json`、读文件内 `cwd`）。
- 形状（`version:1`）实测：`{version, at, pid, procStart, sessionId, cwd, next, todo, human}`，
  用例 `deepEqual(Object.keys(m).sort(), [...])` 逐字段锁住；`at` 为 ISO 毫秒、`procStart` 与状态文件同口径。
- 写：仅 `off` + 非空 `next`；`session_shutdown` **不删**（用例断言 shutdown 后 marker 仍在、状态文件已删）。
- 删：同 cwd 的 `on` 成功（工具 + `/auto on`）/ `handoff` 成功；TTL 24 h 与消费后删除**不在本包**。

## 3. 验收读数（自己跑的）

```
npm test                        → tests 109 / pass 109 / fail 0（基线 102 ⇒ 新增 7）
npx tsc --noEmit -p tsconfig.json → exit 0（0 报错）
npm run check（import smoke）   → import smoke ok
```

阴性对照（临时在 `writeNextMarker` 里 `return null` 禁掉写盘，跑 `node --test test/next-marker.test.mjs`）：
`tests 7 / pass 2 / fail 5`，即「裸 off 不写」与「短哈希口径」两条按设计仍绿（它们不依赖写入），
其余 5 条变红，例如：

```
✖ off + next 写出 marker：形状逐字段符合 §1.1，且 session_shutdown 不删
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
  + actual - expected
  + undefined
  - '跑 §2 的回归并回填读数'
      at test/next-marker.test.mjs:34:10
```

对照后已 `cp` 回原文件（`grep 阴性对照 src/units/session/marker.ts` 无残留），再跑全绿。

## 4. 用例清单（`test/next-marker.test.mjs`）

1. `off + next` 写 marker：路径 = `next/<sha8>.json`、九字段逐个断言、shutdown 不删、审计 `next-marker-write`。
2. 裸 `off` 不写（阴性对照）+ `listNextMarkers().length === 0`。
3. 同 cwd 的 `auto_switch on` 与 `/auto on` 都销 marker（审计 `next-marker-clear`）。
4. `handoff` 成功 ⇒ `details.markerCleared === true` 且文件消失。
5. `handoff` 被拒（`old_busy`）⇒ marker 留着（没接手就不销）。
6. 模块层：空白 `next` 不写盘 / `next` 去首尾空白 / `list` 原样透出外部字段（`owner`）/ 无 marker 时 `clear` 是 no-op。
7. `cwdTag` 只有一个口径：marker 文件名段与 `boot-consumed/` 后缀同值。

`PI_AUTO_HANDOFF=manual`、settle 编排、`off` 清场等既有 102 条用例全绿 ⇒ 行为未变。

## 5. 残留 / 交接口

- **R1**：`next` 为空但给了 `todo`/`human` ⇒ 不写 marker（按契约「`next` 非空才写」）。若 C 需要「只有 todo 也算意图」，得改契约。
- **R2**：marker 里 `procStart` 读不到时写空串（字段仍在，不省略）；watcher 需按「空串 = 只能按 pid 判」处理。
- **R3**：`on` 的清理放在 `setKeepAlive`，因此**任何**同 pid 外的会话只要 cwd 相同、`on` 成功就会销 marker；
  这是有意的双开守卫，但意味着「不同机器/不同 state 根」不共享判据。
- **R4**：`listNextMarkers()` 未导出到 `src/contract.ts`（`contract.ts` 的纪律是「加名字前先确认消费方」，C 不 import B）。
  需要 JS 消费方时再加一行。
- **R5**：`package-lock.json` 里 pi-auto 的版本仍停在 3.1.0（本仓既有状态，历来不随每次 bump 同步）；本批未动。
- 未做（越界）：watcher 本体、systemd 单元、`registry.tsv`、`~/.pi/agent/bin/**`。
