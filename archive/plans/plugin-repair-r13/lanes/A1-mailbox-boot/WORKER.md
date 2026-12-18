# A1 lane 回报：mailbox boot 判据单源

基线 `f082bb4`。未 commit、未升版本、未 `npm install`。

## 改的文件（只在这 5 个里，全部属「只许改」清单）

| 文件 | 改动 |
|---|---|
| `pi-mailbox/index.ts` | `writePresence()` 里手抄的两行 → `const marker = bootMarker(process.env)` + `boot: marker.boot` / `bootSession: marker.bootSession`；import 加 `bootMarker`；注释写「口径在 kit」，并记两条可见语义（`PI_HUB_BOOT` 只认 `"1"`、其余 trim 后非空即真、空白=没写） |
| `pi-mailbox/test/boot-marker.test.mjs`（新） | 5 条用例：4 正 + 1 阴性控制；harness 同 `presence.test.mjs`（`await import("../index.ts?t=…")` + 假 `pi`/`ctx`，真跑 `session_start` 写名册，再从 `<root>/presence/<pid>.json` 读回来断言）。每条用例先 `delete` kit 的五个 `BOOT_ENV` 名，宿主 env 不漏进用例 |
| `pi-mailbox/src/log.mjs`（仅头注释） | 记一句：本文件的唯一名轮转不进 kit（`contract.mjs` 出口零 kit 运行时依赖，同 `presence.mjs:13` 的 `pidAlive` 口径），kit 的 `rotateLogUnique` 只服务非契约消费方 |
| `pi-mailbox/contract.md` | boot 标记表补「判据由 `pi-plugin-kit.bootMarker(env)` 给出」+ `PI_AUTO_SESSION_ID` 一行（只判 boot、不编名字）+ trim/空白=没写一句；`bootSession` 字段行补「去空白后非空」 |
| `pi-mailbox/CHANGELOG.md` | 新增 `## Unreleased` 段一行（0.10.0 已于 `164b88f` 发布，故不写进已发布段）；含用例数 119 → 124 |

未碰：`registry.tsv`、`package-lock.json`、`pi-plugin-kit/**`、`scripts/**`、`gate.sh`、`presence.mjs`。
（工作树里 `pi-plugin-kit/index.mjs`、`pi-plugin-kit/test/kit.test.mjs`、`scripts/check-registration-matrix.mjs` 的改动来自 A2/A3 lane，不是本 lane。）

## 用例（4 正 + 1 负）

| # | env | 断言 |
|---|---|---|
| 1 | `PI_AUTO_SESSION_ID="auto-1"` | `boot=true`、`bootSession=null`（旧实现漏认这一个） |
| 2 | `PI_BOOT_SESSION_ID="  boot-7  "` | `boot=true`、`bootSession="boot-7"`（trim） |
| 3 | `PI_BOOT_SESSION_ID=""` + `PI_HUB_BOOT=""`；另一条 `"   "`/`" "` | `boot=false`、`bootSession=null` |
| 4 | `PI_HUB_BOOT="1"`（以及 `+PI_BOOT_SESSION_ID`） | `boot=true`、`bootSession="hub-boot"`（显式 id 优先） |
| 5（阴性控制） | `PI_HUB_BOOT="true"` | `boot=false`、`bootSession=null`（只有字面量 `"1"` 是开关位） |

## 阴性控制实测读数（旧实现跑新用例）

`git stash push -- pi-mailbox/index.ts` ⇒ 跑 `node --test pi-mailbox/test/boot-marker.test.mjs`：

```
ℹ tests 5   ℹ pass 2   ℹ fail 3
✖ #1 actual: false, expected: true            （PI_AUTO_SESSION_ID 不认）
✖ #2 actual: '  boot-7  ', expected: 'boot-7'  （不 trim）
✖ #3 actual: '', expected: null                （boot:false 却给了 bootSession）
```

恢复（`git stash pop`）后同一文件 5/5 绿。⇒ 第 1、2、3 条为真负控，第 4、5 条为防回归（旧实现同样应绿）。

## 判据命令读数

```text
npm test -w pi-mailbox            → ℹ tests 124  ℹ pass 124  ℹ fail 0   （基线 119 → 124，+5）
node pi-mailbox/bin/contract-check.mjs → SUMMARY pass=28 fail=0
bash .pi/plans/plugin-repair-r13/gate.sh --lane A
  PASS A1 静态  rc=0  A1 bootMarker single source + contract kit-free
  PASS A2 静态  rc=0
  FAIL A3 静态  rc=1  （A3 归别的 lane：pi-auto/reload-queue 未迁移）
npx tsc --noEmit -p pi-mailbox/tsconfig.json → rc=0
```

A1 静态一度 FAIL（`contract-imports-kit`）：根因是 gate 旧判据对 `presence.mjs:13` **注释散文**里的
`pi-plugin-kit` 字样做裸 grep（f082bb4 就红，与本次改动无关）。已上报 supervisor，裁定为「判据错、注释没错」，
由 supervisor 自行把 `check_a1` 收紧成只看 `import/export … from "pi-plugin-kit"` / `require("pi-plugin-kit")`；
本 lane 未改 gate.sh。改后 A1 行 PASS（见上面读数）。

## 遗留风险

1. `pi-plugin-kit` 里 `BOOT_ENV` 的注释仍写着「`pi-mailbox/index.ts` 只认其中四个」——这句现在过期了（mailbox 已五名全认）。该文件属 A3 lane，本 lane 未动，需 A3 或后续顺手改。
2. `pi-plugin-kit` 依赖仍是 `0.4.0`（已含 `bootMarker`），行为已对齐；若 A3 把 kit 升到 `0.5.0`，mailbox 的 pin 需随之处理（本 lane 禁改 `package-lock.json`/版本）。
3. CHANGELOG 用了新建的 `## Unreleased` 段：发布时需挪到具体版本号下（本 lane 禁升版本）。
