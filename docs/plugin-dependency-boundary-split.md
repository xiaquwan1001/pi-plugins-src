# 插件内容/依赖收回插件侧：hub 最小接入与 peer 爆炸拆除方案

日期：2026-12-26
范围：pi-plugins monorepo（插件侧）对 hub（pi-hub-server 0.83.0）安装面的依赖拆分评估与落地。
本文件是插件侧方案与交接记录；hub 仓文件由 hub 侧按本文「Hub 侧配合清单」执行，插件侧不改 hub。

## 1 现状与 hub 实际消费面

hub 的接缝已收敛在 `pi-hub-server/src/plugin-boundary/`，核心 `src/**` 不直接 import 插件包。
hub 对三个插件包的实际消费**只有纯 Node 契约符号**：

| hub 文件 | 插件包 / 导出 | 实际消费符号 |
|---|---|---|
| `src/plugin-boundary/contracts.mjs` | `pi-mailbox/contract` | 静态 import：`mailboxRoot`、`writeMessage`、`MAILBOX_API_VERSION`（原函数 identity 透出） |
| 同上 | `pi-session-integrity/core` | `createRequire` 解析 + 版本门 `CORE_API_VERSION === REQUIRED_CORE_API(3)`；`DEFAULT_TTL_MS`、`STATE_DIRNAME`、`canonicalSessionPath`、`sessionKey`、`ownersDir`、`ownerPath`、`procStartTime`、`ownerAlive`、`pidAlive` |
| 同上 | `pi-auto-unattended/contract` | `createRequire` 解析；`AUTO_API_VERSION` 等版本探针 + `loadAutoContract()` 透传给 `auto-status.mjs` |
| `src/session-owner.mjs` | 经 `contracts.mjs` | `mailboxRoot` / `writeMessage` / `CORE_STATUS` / `REQUIRED_CORE_API` / `OWNER_TTL_MS` / `STATE_DIRNAME` / owner 指针 core 原语与 `hasIntegrityCore()` |
| `src/auto-status.mjs` | 经 `contracts.mjs` | `loadAutoContract()` 返回模块的 `describeSession` / `sessionParked`，接受 `AUTO_API_VERSION` v1/v2/v3，坏 contract fail-open |
| `test/plugin-core-api.mjs` 等 | 同三入口 | 契约版本/导出面/`~` 展开/降级集成断言（只 import 子路径） |

其他插件包（`pi-session-registry`、`pi-session-inject`、`pi-plugin-kit`、`pi-auto-core`、`pi-auto-boot`、`pi-auto-lease`）
只是上述包的传递运行时依赖；hub 不直接 import，也不加载任何扩展本体。

### 问题根因

hub `package.json` 依赖 `pi-mailbox` / `pi-session-integrity` / `pi-auto-unattended` / `pi-hub-protocol`。

- `pi-mailbox`、`pi-session-integrity`、`pi-session-registry` 的 `@earendil-works/pi-coding-agent` peer 早已标 optional。
- `pi-auto-unattended@7.6.0`、`pi-auto-boot@0.1.2`、`pi-auto-lease@0.2.2`（以及同族 `pi-auto-bg` / `pi-auto-timer`）
  的 peer **未标 optional**。npm 7+ 会自动安装非 optional peer ⇒ 独立安装 `pi-hub-server` 时被拉入
  `@earendil-works/pi-coding-agent` 及其 openai / @anthropic-ai/sdk / @google/genai / @aws-sdk 等传递树。
- 实测（2026-12-26）：全新 `npm install pi-hub-server@0.83.0 --ignore-scripts` 后 `node_modules` = **178 MB**，
  `node_modules/@earendil-works` 43 MB，`@aws-sdk` 8.7 MB，`@google` 13 MB，`@anthropic-ai` 15 MB；
  `npm ls @earendil-works/pi-coding-agent --all` 显示由 `pi-auto-unattended` / `pi-auto-boot` / `pi-auto-lease`
  的非 optional peer 自动装出，并被 hoist 显示在 mailbox/integrity 下。

## 2 方案比较

| 方案 | 做法 | 优点 | 成本/风险 | 结论 |
|---|---|---|---|---|
| A 独立轻量契约包 | 拆 `pi-mailbox-contract` / `pi-session-integrity-contract` / `pi-auto-unattended-contract`（或子包），hub 只依赖契约包；完整插件包由插件侧发布 | 语义最干净：hub 安装面真正只含契约；未来可独立迭代契约 | 3 个新 npm 名 + workspace/发布/catalog/CI 矩阵/契约门改造；插件包需 re-export 契约包以保 identity；hub 需改 import 与依赖，版本兼容门要双仓发布顺序；当前契约包本身已是纯 `.mjs` 子路径，拆包新增收益小于本次风险 | 暂不首选，可作为后续阶段（若 hub 要彻底不安装插件包本体） |
| B 并入 pi-hub-protocol | 把 mailbox/integrity/auto 契约塞进 protocol 的 endpoints/生成物 | 单一依赖、零额外包名 | 语义层不同：protocol 是 hub↔客户端 HTTP/SSE 端点/事件/字段 schema 真源 + 生成器/夹具；插件契约是 hub↔本机插件状态/文件协议。并入会让 protocol 承担本机插件版本协商（CORE_STATUS/AUTO_API v1/v2/v3 fail-open），且插件仓与 hub 协议发布强耦合；插件扩展本身仍需读这些契约 | 不推荐 |
| C 保留插件包 + host peer 全 optional + 纯 Node 契约子路径 | 给非 optional 的插件包补 `peerDependenciesMeta."@earendil-works/pi-coding-agent".optional = true`；继续用已存在的 `pi-mailbox/contract`、`pi-session-integrity/core`、`pi-auto-unattended/contract` | 改动最小、无新包名/无 import 变更/无 hub 代码改动；npm 不再自动装 pi 与 LLM SDK；真实 pi 宿主仍满足 peer 并加载扩展；identity、版本门、fail-open 全部不变；可立即用机检 C38 锁回归 | hub 仍会在 `node_modules` 里装插件包本体（纯 JS/TS 源码，体积小，无 pi 依赖）；如果未来要求「连插件包本体都不装」，再走 A | **本次推荐并已落地** |

### 兼容/版本门/降级语义（方案 C 保持不变）

- **版本门**：`pi-session-integrity/core` 的 `CORE_API_VERSION=3` 与 hub `REQUIRED_CORE_API=3` 关系不变；不匹配仍 fail-open 到 CLI/无指针。
- **诊断**：`CORE_STATUS`、`CONTRACT_STATUSES`、`AUTO_STATUS` 计算方式不变。
- **fail-open**：integrity core 解析失败/版本不符 ⇒ 无指针；auto contract 缺失/坏 JSON/身份不符 ⇒ `parked=false/exempt=false`；mailbox 仍静态 import、装不上启动失败。
- **identity**：`mailboxRoot`/`writeMessage`/core 原语仍是插件包原函数，未复制第二份实现。
- **真实 pi 宿主**：peer 仍声明 `@earendil-works/pi-coding-agent >=1.0.0`，仅由非 optional 变为 optional；宿主已提供 peer 时照常满足，扩展加载路径/`pi` manifest 未改。

## 3 本次插件侧实质改动

修改 5 个 pi-auto 家族包的 manifest（只改依赖元数据，不改运行代码）：

| npm 包 | 新版本 | 改动 |
|---|---|---|
| `pi-auto-boot` | `0.1.3` | host peer 标 `optional: true` |
| `pi-auto-lease` | `0.2.3` | host peer 标 `optional: true` |
| `pi-auto-bg` | `0.2.4` | host peer 标 `optional: true` |
| `pi-auto-timer` | `0.2.4` | host peer 标 `optional: true` |
| `pi-auto-unattended` | `7.6.1` | host peer 标 `optional: true`；依赖下限抬到 `pi-auto-boot ^0.1.3` / `pi-auto-lease ^0.2.3`，避免解析到仍非 optional 的旧版 |

已具备 optional host peer（本次不改 manifest，仅列为闭包校验对象）：
`pi-mailbox`（npm 0.16.1 起；本地 0.17.0 已含无关的 `--wake` 功能）、`pi-session-integrity@0.12.0`、`pi-session-registry@0.2.2`；
`pi-auto-core` / `pi-session-inject` / `pi-plugin-kit` 无宿主 peer。

新增机检门 **C38**（`tests/contracts/contract-check.mjs`）：
1. hub 插件依赖闭包 9 个 workspace 包的宿主 peer（`@earendil-works/*` / `@mariozechner/*` / `typebox`）必须全部 `optional: true`；
2. 三个纯 Node 契约入口（`pi-mailbox/contract`、`pi-session-integrity/core`、`pi-auto-unattended/contract`）
   的传递 ESM import 闭包只允许 `node:*` 与闭包内 workspace 包，不能出现宿主包。

方案文档：`docs/plugin-dependency-boundary-split.md`。根 `README.md` 可移植性契约补 optional peer 口径。

## 4 实跑验证与读数（2026-12-26）

- `node tests/contracts/contract-check.mjs`：`SUMMARY pass=38 fail=0 skip=0`（含 C38：9 个闭包包 host peer 全 optional；三契约入口 31 个 `.mjs` 传递 import 零宿主依赖）。
- 修改包测试：
  - `npm test -w pi-auto-unified/pi-auto`：151/151 pass
  - `npm test -w pi-auto-unified/pi-auto-boot`：20/20 pass
  - `npm test -w pi-auto-unified/pi-auto-lease`：9/9 pass
  - `npm test -w pi-auto-unified/pi-auto-bg`：18/18 pass
  - `npm test -w pi-auto-unified/pi-auto-timer`：27/27 pass
- `npm run typecheck`：通过；`node scripts/check-catalog.mjs`：PASS；`scripts/check-release-face.sh --offline`：SUMMARY pass=28 fail=0；
  `node scripts/check-portability.mjs`：27/27 PASS；`node scripts/prepublish-scan.mjs`：block=0；`lint-registry`/`check-repo-hygiene`：OK。
- 本地 pack 安装证据（把闭包 11 个包 `npm pack` 到临时目录，用 `file:` tarball 安装）：
  - 安装后 `node_modules` = **1.7 MB**；
  - `find node_modules -name '@earendil-works' -o -name openai -o -name '@anthropic-ai' -o -name '@google' -o -name '@aws-sdk'` 无命中；
  - `npm ls @earendil-works/pi-coding-agent --all` ⇒ `(empty)`；
  - `import pi-mailbox/contract / pi-session-integrity/core / pi-auto-unattended/contract` 成功，版本读数 `2 / 3 / 3`。
- 对照基线（全新 `npm install pi-hub-server@0.83.0`）：`node_modules` = **178 MB**，含 `@earendil-works/pi-coding-agent@1.12.0`。
  修复后 hub 侧复装预期为服务端本体 + 插件闭包（MB 级），不再含 pi/LLM SDK。

## 5 待发布清单与顺序

本次改动尚未在本文执行 npm publish；按依赖顺序发布（boot/lease 先于 pi-auto-unattended）：

1. `pi-auto-boot@0.1.3`
2. `pi-auto-lease@0.2.3`
3. `pi-auto-bg@0.2.4`
4. `pi-auto-timer@0.2.4`
5. `pi-auto-unattended@7.6.1`

注：`pi-mailbox@0.17.0` 已在本地抬版（`--wake` 功能，与本次 peer 修复独立；npm 当前 latest 0.16.1 已带 optional peer），
是否随本轮一起发布由发布流程决定；hub 对 `pi-mailbox` 的最低要求仍是 `>=0.16.1`。
其他非 hub 依赖闭包的插件包（如 pi-agent-handoff 等）仍保留非 optional 宿主 peer，不在本次范围，后续如需统一可另开一轮扫尾并在 C38 扩围。

## 6 Hub 侧配合清单（由 hub 侧执行，插件侧不改 hub 文件）

1. **发布顺序**：等上述 5 个 npm 包发布完成（或 hub 冒烟使用本地 tarball 验证后发布）再更新 hub。
2. **`pi-hub-server/package.json` 推荐依赖集合**（保持非精确锁版本口径，兼容 hub `plugin-core-api.mjs` 的 `NON_PIN_SPEC`）：

```json
{
  "dependencies": {
    "pi-auto-unattended": ">=7.6.1",
    "pi-hub-protocol": "latest",
    "pi-mailbox": ">=0.16.1",
    "pi-session-integrity": ">=0.12.0"
  }
}
```

   - 如同时发布 `pi-mailbox@0.17.0`，可把下限抬到 `>=0.17.0`；契约面不变时非必须。
   - 不需要新增/删除契约包依赖；不需要引入 pi-coding-agent 作为 dependency。
3. **module specifier / 导出名 / 版本号均不变**：
   - `pi-mailbox/contract`：`mailboxRoot`、`writeMessage`、`MAILBOX_API_VERSION=2`
   - `pi-session-integrity/core`：`CORE_API_VERSION=3` 及现有 core 原语
   - `pi-auto-unattended/contract`：`AUTO_API_VERSION=3`（hub 仍支持 v1/v2/v3）
   - **不需要**改 `src/plugin-boundary/contracts.mjs` / `index.mjs` / 核心 `src/**`；
   - **不需要**改 `pi-hub-protocol` 契约/生成物/fixtures（方案 C 不把插件契约并入 protocol）。
4. **刷新锁与安装树**：更新 package.json 后重新生成 `package-lock.json`（或删除旧 lock/node_modules 后 `npm install --ignore-scripts`）。
   仅 `npm install` 但 lock 仍钉旧版 7.6.0/0.1.2/0.2.2 时，非 optional peer 仍会留在旧 lock 里。
5. **验收命令**（hub 仓根/pi-hub-server 下）：
   - `npm ls @earendil-works/pi-coding-agent --all` 期望 `(empty)`（不再有 pi-coding-agent/LLM SDK）；
   - `du -sh node_modules` 应从 ~178 MB 降到 MB 级（不含外部 web 构建产物外的 LLM SDK 树）；
   - `node test/plugin-core-api.mjs`、`node test/plugin-boundary.mjs`、`node test/pi-auto-contract.mjs`、`node test/owner-attach.mjs`、`node test/session-owner.mjs`、`bash scripts/gate.sh --fast`；
   - 可选：在无 `@earendil-works/pi-coding-agent` 的干净临时目录 `npm install pi-hub-server@<新版本> --ignore-scripts` 后确认无 pi/LLM SDK 且三契约可 import。
6. **可选文档更新**：`pi-hub-server/docs/PLUGIN-BRIDGE.md` §3 的依赖声明可补一句「插件包 host peer 均为 optional，hub 安装不再拉入 pi-coding-agent；契约入口/版本号不变」。

## 7 残余项

- 本轮按方案 C 保留「hub 依赖完整插件包」形态（仅解除 peer 爆炸）；如后续要求 hub 安装树里完全不出现插件扩展源码/无关依赖，可按方案 A 拆契约包并迁移 specifier。
- 非 hub 闭包插件包的宿主 peer optional 扫尾未做（不影响 hub 独立安装）。
- 本次未执行 npm publish；待发布版本清单与顺序见 §5。
