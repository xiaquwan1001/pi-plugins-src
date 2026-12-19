# B1 注释精简/删除审计（只读）

> 审计对象：HEAD `94f2607`，工作树干净；范围 = 仓库内 21 个 workspace 包的源码（`*.ts/*.mjs/*.cjs/*.js`，排除 `node_modules`、`dist`、`test/`、`*.test.*`）。本文只做调研与统计，不改任何源码/配置。

## 摘要

- 现状：21 个包源码共 **34820 行**，其中注释 **6879 行（19.8%）**；JSDoc 占注释主体（5708 行，约 83%），且注释以 why/事故/契约为主，**不可整体删除**。
- 10 个候选包共 **29049 行**，注释 **5377 行（18.5%）**；结构上「保留」占大头，「可删」集中在历史流水账/过程记录/重复示例，估算 **可删约 380 行 + 改写压缩约 330 行 = 约 710 行（占 10 包注释约 13.2%、占总 LOC 约 2.5%）**。
- 建议：P0 先删无风险的版本/日期流水账（约 80–120 行），P1 压缩长头注释，P2 才做跨包去重与迁 docs；每批按「行为保持 + 测试 + 契约」三道闸门验证，公共导出 JSDoc 不删。

## 1. 量化现状

### 1.1 统计口径

- **总 LOC** = 文件总行数（含空行与注释）；**注释行** = 去空白后以 `//`、`/*`、`/**`、`*`、`*/` 开头的整行（含块注释内的 leading `*` 行）；`trailing` 为行尾 `//`（单独计数，未并入注释行）。
- `JSDoc` 以 `/**` 开头的块；`块` 为普通 `/* */`；`行` 为 `//`；`avg 块字数` 为注释块内字符数平均值；`平均字符/行` 为注释行 trim 后平均字符数。

### 1.2 按包统计（10 个候选包 + 2 个高注释占比包）

| 包 | 源码文件 | 总 LOC | 代码行 | 注释行 | 注释占比 | JSDoc行/块行/行注释行 | 平均字符/行 | 最长块 |
|---|---:|---:|---:|---:|---:|---|---:|---:|
| pi-taskboard | 12 | 5579 | 5041 | 255 | 4.6% | 133/18/104 | 46.1 | 14 行 |
| pi-auto | 27 | 5056 | 3571 | 1142 | 22.6% | 918/16/208 | 40.9 | 23 行 |
| pi-mailbox | 12 | 3812 | 2785 | 855 | 22.4% | 648/12/195 | 44.4 | 47 行 |
| pi-session-integrity | 12 | 2873 | 2150 | 562 | 19.6% | 463/19/80 | 39.8 | 28 行 |
| web-search | 10 | 2808 | 2191 | 387 | 13.8% | 299/33/55 | 57.0 | 54 行 |
| pi-agent-handoff | 13 | 2491 | 1631 | 709 | 28.5% | 601/8/100 | 49.4 | 44 行 |
| pi-peer-agent | 9 | 2427 | 1557 | 734 | 30.2% | 667/2/65 | 37.9 | 25 行 |
| pi-file-write-guard | 9 | 1749 | 1133 | 451 | 25.8% | 385/4/62 | 54.6 | 25 行 |
| pi-project-rules | 4 | 1533 | 1373 | 67 | 4.4% | 42/4/21 | 35.6 | 12 行 |
| pi-session-registry | 2 | 721 | 459 | 215 | 29.8% | 202/3/10 | 38.7 | 20 行 |
| **10 包合计** | **110** | **29049** | **21891** | **5377** | **18.5%** | **4358/119/900** | — | 54 行 |
| pi-plugin-kit（对照） | 1 | 1051 | 488 | 505 | 48.0% | 493/10/2 | 32.2 | 34 行 |
| pi-hub-client（对照） | 1 | 277 | 154 | 110 | 39.7% | 106/0/4 | 41.8 | 23 行 |
| **全仓 21 包** | — | **34820** | **25724** | **6879** | **19.8%** | **5708/140/1031** | — | 54 行 |

- 10 包中注释/代码行比约 **24.6%**（5377 对 21891），但去掉 JSDoc 后行注释仅 900 行（16.7%）、块注释 119 行（2.2%）。
- 全仓 21 包注释行/代码行约 **26.7%**（6879 / 25724）。
- 块规模：10 包中 ≥6 行的注释块 285 个共 2916 行；≥10 行 105 个共 1671 行；≥15 行 45 个共 977 行。

### 1.3 最长注释块 Top 10

| # | file:line 范围 | 行数 | 类型 | 字符数 |
|---|---|---:|---|---:|
| 1 | web-search/src/config.ts:1-54 | 54 行 | JSDoc | 2380 |
| 2 | pi-mailbox/bin/contract-check.mjs:2-48 | 47 行 | 行注释 | 2754 |
| 3 | pi-agent-handoff/extensions/pi-agent-handoff.ts:1-44 | 44 行 | JSDoc | 3298 |
| 4 | pi-mailbox/index.ts:1-38 | 38 行 | JSDoc | 1898 |
| 5 | pi-plugin-kit/index.mjs:688-721 | 34 行 | JSDoc | 1375 |
| 6 | pi-agent-handoff/src/providers/hub.ts:1-29 | 29 行 | JSDoc | 1535 |
| 7 | pi-session-integrity/src/owner.mjs:1-28 | 28 行 | JSDoc | 1218 |
| 8 | pi-session-integrity/core.mjs:1-28 | 28 行 | JSDoc | 1131 |
| 9 | pi-file-write-guard/src/readkind.ts:1-25 | 25 行 | JSDoc | 1596 |
| 10 | pi-peer-agent/src/transports/hub.mjs:1-25 | 25 行 | JSDoc | 1302 |

（并列第 10：`pi-file-write-guard/src/bashgate.ts:1-25`，25 行，1236 字符。）

### 1.4 可复算命令

```bash
# 1) 每包注释行/总 LOC/占比（Python 状态机版，口径见上）
python3 - <<'PY'
import os,re,sys
PKGS="pi-taskboard pi-auto pi-mailbox pi-session-integrity web-search pi-agent-handoff pi-peer-agent pi-file-write-guard pi-project-rules pi-session-registry".split()
for pkg in PKGS:
    tot=com=jsdoc=blk=line=num=0
    for root,dirs,fs in os.walk(pkg):
        dirs[:]=[d for d in dirs if d not in ('node_modules','dist','.git')]
        for fn in fs:
            if not fn.endswith(('.ts','.mjs','.cjs','.js')): continue
            p=os.path.join(root,fn)
            if '/test/' in p or p.endswith(('.test.mjs','.test.ts')): continue
            inb=False
            for raw in open(p,encoding='utf-8',errors='replace'):
                s=raw.strip(); tot+=1
                if not s: continue
                if inb:
                    com+=1; num+=1
                    if '*/' in s: inb=False
                    continue
                if s.startswith('/**') or s.startswith('/*'):
                    com+=1; num+=1
                    if s.startswith('/**'): jsdoc+=1
                    else: blk+=1
                    if '*/' not in s[2:]: inb=True
                elif s.startswith('//'):
                    com+=1; line+=1
    print(f"{pkg}\tLOC={tot}\tcomment={com}\t{com/tot*100:.1f}%\tJSDoc={jsdoc}\tline={line}")
PY

# 2) 历史/日期/版本流水账行（可删重点线索，10 个候选包）
grep -rnE '^\s*(//|\*|/\*).*(20[0-9]{2}-[0-9]{2}-[0-9]{2}|已删|已退役|退役|以前|旧版|旧实现|原来|不再|已废弃|迁移|照搬|PLAN §|lane [A-Z]|第 [0-9]+ 轮)' \
  --include='*.ts' --include='*.mjs' --include='*.cjs' --include='*.js' \
  --exclude-dir=node_modules --exclude-dir=test --exclude='*.test.*' \
  pi-taskboard pi-auto pi-mailbox pi-session-integrity web-search pi-agent-handoff pi-peer-agent pi-file-write-guard pi-project-rules pi-session-registry | wc -l

# 3) 长注释块 ≥10 行清单（node 简版，块起始行号）
node -e '
const fs=require("fs"),path=require("path");
const P=process.argv.slice(1);
function walk(d,o=[]){for(const n of fs.readdirSync(d)){if(n==="node_modules"||n==="dist"||n==="test")continue;const f=path.join(d,n);const s=fs.statSync(f);if(s.isDirectory())walk(f,o);else if(/\.(ts|mjs|cjs|js)$/.test(n)&&!/\.test\./.test(n))o.push(f)}return o}
for(const pkg of P)for(const f of walk(pkg)){const ls=fs.readFileSync(f,"utf8").split("\n");let i=0;
while(i<ls.length){const t=ls[i].trim();
if(t.startsWith("/*")||t.startsWith("//")){let j=i;const block=t.startsWith("/*");
if(block){while(j<ls.length&&!ls[j].includes("*/"))j++;j++;}else{while(j<ls.length&&ls[j].trim().startsWith("//"))j++;}
if(j-i>=10)console.log(`${f}:${i+1}-${j}\t${j-i} 行`);i=j;}else i++;}}
' pi-taskboard pi-auto pi-mailbox pi-session-integrity web-search pi-agent-handoff pi-peer-agent pi-file-write-guard pi-project-rules pi-session-registry
```

实测：历史/日期/版本线索共 272 行命中历史关键词、112 行带日期，去重后 **352 行（占 10 包注释 6.5%）**；但其中大量日期是「事故 why」，只能压缩不能全删（见分类判据）。

## 2. 分类判据（保留 / 可删 / 改写）

### 2.1 保留（必须留）

**判据**：注释承载代码本身表达不出的信息，删除会造成行为/契约/决策依据丢失。命中任一即保留：
1. **why/坑/事故**：解释为何这样写、绕过什么坑（如 `pi-auto/src/units/timer/store.ts:79`、`pi-file-write-guard/src/bashgate.ts:12-25`）。
2. **权衡与不显然行为**：多个看似等价实现中为何选 A（如 `pi-auto/src/units/bg/store.ts:161` 「为什么是退休而不是迁移」）。
3. **契约出处与跨包不变量**：`CORE_API_VERSION`、`contractVersion`、`PLAN §`、接口版本/字段冻结面（如 `pi-session-integrity/core.mjs:24-28`）。
4. **安全边界**：fail-closed 方向、trust boundary、危险动作的禁止（如 `web-search/src/config.ts:46-54`、`pi-file-write-guard/src/readkind.ts:14-25`）。
5. **公共 API JSDoc**：导出的函数/常量/类型上的 `@param/@returns/@deprecated` 与语义说明；发布面（`pi-plugin-kit/index.mjs`、`pi-session-registry/lib`、`pi-session-integrity/core`）尤其不可删。
6. **测试/机检直接依赖的文字**：见 §4.5 锚点。

**保留反例（错误删除）**：删掉 `pi-auto/src/units/session/idle.ts:21` 的 `@deprecated` 说明 → 使用者不知道默认值已变 0；删掉 `pi-session-integrity/core.mjs:24-28` 的导出口径 → 不知道 `CORE_API_VERSION` 只增不改。

### 2.2 可删（安全删除）

**判据**：删除后行为、测试期望、契约与排查能力均不损失：
1. **逐行复述代码**：注释只是把下一行代码翻成中文/英文，未增加任何约束（如 `pi-peer-agent/src/policy.mjs:103,124,129` 的 `// 1. 入参闸` 等步骤编号若下方调用已自明则可删）。
2. **已删除代码/旧版本号流水账**：`2026-12-07 pi-auto 2.0 …已删`、`0.3.0 那套已停写`、C 编号逐轮增删记录（`pi-mailbox/bin/contract-check.mjs:14-45` 最典型）、`lane D/B/H` 内部流程引用（`pi-taskboard/src/boot.mjs:768-786`）。
3. **被测试覆盖的显而易见描述**：测试已经断言、注释只剩「这里做 X」的句子。
4. **口号/AI 腔/重复标题**：无信息量的「唯一真源」「一个不变量」重复宣告、emoji/感叹号口号、文件内重复三遍的同一说明（如 `pi-file-write-guard/src/readkind.ts:1-25` 与 `32-44` 重复讲 fail-closed 分支）。
5. **无主 TODO/调试痕迹**（本次扫描未发现需要保留的 FIXME 类注释）。

**可删反例（误删）**：`pi-mailbox/bin/contract-check.mjs:14-45` 可删的是「逐轮增删流水」，但其中 `C34`/`C7` 等当前仍生效的检查映射不能丢，需在压缩后保留指向 test/代码的事实；`pi-auto` 里带日期的注释是事故 why，不能当流水账整段删（只能改写压缩）。

### 2.3 改写（压缩/迁移）

**判据**：信息有价值但形态冗长或放错位置：
1. **长块压缩成 1–2 行 why**：把 20–50 行文件头压成「目的 + 一句 why + 关键不变量」，细节靠代码/测试自证。
2. **移去 docs/tests**：环境变量清单、JSON 示例、CLI 子命令表、模块文件地图，文档已有或应有真源（如 `web-search/src/config.ts:34-44` 的 env 清单、`pi-project-rules/bin/project-rules.mjs:2-13` 的子命令表）。
3. **重复注释合一**：同一事实在扩展层与 core/头注释各写一遍，保留一处指向另一处（如 `pi-session-integrity/core.mjs:9-18` 与 `extensions/session-guard.ts:8-16`，`pi-file-write-guard/src/readkind.ts:1-25` 与 `32-44`）。
4. **改写反例（压过头）**：把 `pi-file-write-guard/src/readkind.ts:14-25` 的「no evidence ⇒ truncated」压没 → 丢了 fail-closed 安全边界；把 `pi-agent-handoff/extensions/pi-agent-handoff.ts:18-33` 的 boundaries 压没 → 丢「子进程不注册工具」「TUI 才换会话」等约束。

## 3. 候选清单（Top 10 可删/可改写热点，每包 ≥1 条）

| # | 热点（file:line 范围） | 行数 | 类别 | 依据 | 预计节省 |
|---|---|---:|---|---|---:|
| 1 | `pi-mailbox/bin/contract-check.mjs:14-45` | 32 行 | 可删 | 逐轮 C 编号增删/退役/日期流水账（含「已删」「退役」「第 6/7 轮审计」），当前有效映射 2-3 行即可 | 约 29 行 |
| 2 | `web-search/src/config.ts:1-54`（重点 34-51） | 54 行 | 改写 | 凭据优先级/env 示例/JSON 配置示例与 README 重复；保留 trust boundary（46-54）压成要点 | 约 25 行 |
| 3 | `pi-agent-handoff/extensions/pi-agent-handoff.ts:1-44` | 44 行 | 改写 | 1-17 机制四步与 boundary 可压成「why + 约束清单」；文件地图 35-44 留 1 行 | 约 16 行 |
| 4 | `pi-auto/src/units/timer/store.ts:179-192` | 14 行 | 改写 | 2026-12-12 决策+`v1/2.0/≤3.2.x` 版本史，压成 3 行 why（另 `idle.ts:1-12` 可删月/版本流水 6 行） | 约 10 行 |
| 5 | `pi-session-integrity/core.mjs:1-28` | 28 行 | 改写 | 0.4.0 重定位历史 + src 文件清单与 `extensions/session-guard.ts:8-16` 重复；保留导出契约 24-28 | 约 12 行 |
| 6 | `pi-peer-agent/src/transports/hub.mjs:1-25` | 25 行 | 改写 | `PLAN §` 反复引用、`2026-12-18 lane B/H` 过程记录、错误词表长段与代码/README 重复 | 约 10 行 |
| 7 | `pi-taskboard/src/boot.mjs:768-786` | 19 行 | 可删/改写 | `2026-12-18 lane D/B/H` 内部流程与委托说明；保留既有导出名 1 行即可 | 约 8 行 |
| 8 | `pi-file-write-guard/src/readkind.ts:1-25` | 25 行 | 改写 | 1-13 的分支枚举与函数体重复，32-44 又重复 fail-closed；保留 branch-5 why 与「1-3 不放宽」 | 约 11 行 |
| 9 | `pi-project-rules/bin/project-rules.mjs:2-13` | 12 行 | 改写 | 子命令表与 `--help`/README 重复，压成 3 行 | 约 6 行 |
| 10 | `pi-session-registry/src/registry.mjs:1-20` | 20 行 | 改写 | 「迁移时逐条对照旧实现」历史映射（`← pi-mailbox/...`）与磁盘布局重复，压成 4-5 行契约 | 约 8 行 |

**其它可顺手处理（非 Top10）**：`pi-mailbox/index.ts:1-38`（改写约 15 行）、`pi-plugin-kit/index.mjs:688-721`（JSDoc 规则列表可压缩约 12 行但须保留签名）、`pi-hub-client/index.mjs:1-23`（改写约 8 行）、`pi-auto/src/units/session/idle.ts:1-12`（可删约 6 行）。

### 3.1 总收益估算（10 个候选包）

| 包 | 注释行 | 可删估算 | 改写压缩估算 | 合计 | 占该包注释 |
|---|---:|---:|---:|---:|---:|
| pi-mailbox | 855 | 70 行 | 55 行 | 125 行 | 14.6% |
| pi-auto | 1142 | 90 行 | 70 行 | 160 行 | 14.0% |
| pi-peer-agent | 734 | 55 行 | 45 行 | 100 行 | 13.6% |
| pi-agent-handoff | 709 | 45 行 | 55 行 | 100 行 | 14.1% |
| pi-session-integrity | 562 | 35 行 | 40 行 | 75 行 | 13.3% |
| pi-file-write-guard | 451 | 25 行 | 30 行 | 55 行 | 12.2% |
| web-search | 387 | 30 行 | 20 行 | 50 行 | 12.9% |
| pi-taskboard | 255 | 15 行 | 5 行 | 20 行 | 7.8% |
| pi-session-registry | 215 | 12 行 | 10 行 | 22 行 | 10.2% |
| pi-project-rules | 67 | 3 行 | 3 行 | 6 行 | 9.0% |
| **合计** | **5377** | **380 行** | **333 行** | **713 行** | **13.2%** |

- 估算口径：可删按历史/日期线索 352 行中约 65% 可整删 + 重复示例/注释约 150 行抽样折算；改写按 ≥10 行块 1671 行的约 20% 压缩率折算；区间约 600–800 行（11%–15%），保守报 **约 710 行 / 13.2% / 占总源码 LOC 约 2.5%**。
- 若含 pi-plugin-kit、pi-hub-client 等其余包，全仓估计可再回收约 150–250 行（合计约 860–960 行），但本轮只对 10 个候选包落结构化估算。

## 4. 安全协议（删除后不损失行为约束）

### 4.1 行为保持判据

1. **纯注释 diff 闸**：本阶段改动必须满足 diff 中所有增删行均为注释行，不触碰任何代码 token（包括 `export const CORE_API_VERSION = 3;` 这类字面量）。验证：
   `git diff -U0 | grep -E '^[+-][^+-]' | grep -vE '^[+-]\s*(//|/\*|\*|\*/)'` 必须为空；且 `git diff --stat` 只应出现 `*.ts/*.mjs` 的注释处。
2. **行为保持**：删注释前后模块导出集合、函数签名、运行时行为不变；对公共导出只改 JSDoc 文字、不改 `@param/@returns` 签名。
3. **契约**：跨包契约文字保留（`CORE_API_VERSION`、`SESSION_INTEGRITY_API_VERSION`、`CONTRACT_VERSION`、`*_API_VERSION`、`contractVersion` 等），修改后重跑 `node pi-mailbox/bin/contract-check.mjs`（全 PASS，允许无 `registry.tsv` 时的诚实 SKIP）。

### 4.2 测试与门禁（每包 npm test + tools/verify.sh）

- 每批按包跑：`npm -w <pkg> test`（`pi-file-write-guard` 的 test 是 `*.test.ts`，`pi-agent-handoff` 需按 package.json 的 env 清空包装执行；直接 `npm -w <pkg> run validate` 最稳）。10 个包的 test 入口均已在 package.json 核实。
- 全仓：`bash tools/verify.sh`（12 腿）与 `bash tools/verify.sh --tests`（14 腿，含逐包实测用例数对账与 G3 skip 上限）；需要更严时加 `--content`。
- 任一 FAIL 即回滚该包该批注释改动；禁止用改测试期望来「通过」注释删除。

### 4.3 公共 API JSDoc 不可删

- `pi-plugin-kit/index.mjs`（发布面 `exports`）、`pi-session-registry/src/registry.mjs` + `registry.d.mts`（类型真源）、`pi-session-integrity/core.mjs`（发布出口 `./core`）、`pi-mailbox/src/contract.mjs` / `index.ts`、`pi-peer-agent`/`web-search` 的导出接口：其导出符号上的 JSDoc 属发布契约，只允许「压缩描述、保留签名与约束」，不得整段删。
- 机检保护：`grep -rnB4 -E '^export (async )?(function|const|class|interface|type)' <pkg>` 人工复核紧邻的 JSDoc；删除时禁止移除 `@param|@returns|@deprecated` 行。

### 4.4 分批与回滚

- 阶段化：P0 只删历史/流水账 → 跑每包 test + contract-check；P1 压缩长头注释 → 跑每包 test + verify.sh；P2 跨包去重/迁 docs → 跑 verify.sh --tests + 文档清单检查。每批独立 commit（本审计不改，落地时执行），单批失败可整批回滚。

### 4.5 机检规则（找候选 + 防误删）

```bash
# A. 找可删候选：日期/版本/退役流水账行（带文件:行）
grep -rnE '^\s*(//|\*|/\*).*(20[0-9]{2}-[0-9]{2}-[0-9]{2}|v[0-9]+\.[0-9]+|已退役|已删|已废弃|旧版|旧实现|迁移时|PLAN §|lane [A-Z])' \
  --include='*.ts' --include='*.mjs' --include='*.cjs' --include='*.js' \
  --exclude-dir=node_modules --exclude-dir=test --exclude='*.test.*' \
  pi-taskboard pi-auto pi-mailbox pi-session-integrity web-search pi-agent-handoff pi-peer-agent pi-file-write-guard pi-project-rules pi-session-registry

# B. 找可改写候选：≥10 行且单行 ≤10 字的极短复述/步骤注释块
rg -n --glob '!**/test/**' --glob '!**/node_modules/**' --glob '*.{ts,mjs,cjs,js}' '^\s*//.{0,12}$' \
  pi-taskboard pi-auto pi-mailbox pi-session-integrity web-search pi-agent-handoff pi-peer-agent pi-file-write-guard pi-project-rules pi-session-registry

# C. 防误删：找出测试/门禁直接读源码文本的锚点（这些文件只准改无关注释，禁止动字面量与代码行）
grep -rnE 'readFileSync\(' --include='*.test.mjs' --include='*.test.ts' --exclude-dir=node_modules \
  pi-taskboard pi-auto pi-mailbox pi-session-integrity web-search pi-agent-handoff pi-peer-agent pi-file-write-guard pi-project-rules pi-session-registry

# D. 防误删：公共导出 JSDoc 保护（导出前 4 行内的 JSDoc 不得整段删除，只许压缩）
node -e '
const fs=require("fs");const P=process.argv.slice(1);
for(const pkg of P){const f=`${pkg}/package.json`;if(!fs.existsSync(f))continue;}
console.log("规则：export 前紧邻 JSDoc 保留签名/@param/@returns；本仓已知锚点：CORE_API_VERSION、boot: true、writeState(");
' pi-taskboard pi-auto pi-mailbox pi-session-integrity web-search pi-agent-handoff pi-peer-agent pi-file-write-guard pi-project-rules pi-session-registry

# E. 改完后的纯注释 diff 闸（必须无输出）
git diff -U0 | grep -E '^[+-][^+-]' | grep -vE '^[+-]\s*(//|/\*|\*|\*/)' || true
```

**已核实的测试/契约读取源码锚点（删除前必查）**：
- `pi-taskboard/test/boot.test.mjs:592` 读 `src/boot.mjs`，正则去 `//` 后断言 `boot: true`。
- `pi-auto/test/pi-auto.test.mjs:1135` 读 `src/units/session/runtime.ts`，断言 `writeState(` 只出现 1 次。
- `pi-session-integrity/test/core.test.mjs:91` 读 `core.mjs` 断言无 `export function sync/restore/syncAll`；`test/reload-cache.test.mjs:129` 按字面量读 `export const CORE_API_VERSION = <数字>;`；`test/salvage.test.mjs:42-78` 读 `guard.mjs`/`commands.mjs`/`core-loader.mjs` 断言钩子与无影子机制。
- `pi-mailbox/bin/contract-check.mjs:423` 的 C7 先去注释再扫描写方（所以改注释不会误触发 C7，但不要删代码行）；C4 按文本读 `CORE_API_VERSION` 字面量。

## 5. 优先级与建议批次

- **P0（先做，低风险，可删）**：历史/流水账/过程引用整删或压成一句。目标：`pi-mailbox/bin/contract-check.mjs:14-45`（约 29 行）、`pi-taskboard/src/boot.mjs:768-786`（约 8 行）、`pi-session-registry/src/registry.mjs:4-19`（约 8 行）、`pi-auto/src/units/session/idle.ts:1-12`（约 6 行）、`pi-peer-agent/src/transports/hub.mjs` 中 `lane`/日期句（约 6 行）。合计约 **60–80 行**。每包 `npm -w <pkg> test` + `node pi-mailbox/bin/contract-check.mjs`。
- **P1（中风险，改写压缩）**：长头注释压成 why+不变量。目标：`web-search/src/config.ts:1-54`（约 25 行）、`pi-agent-handoff/extensions/pi-agent-handoff.ts:1-44`（约 16 行）、`pi-session-integrity/core.mjs:1-28`（约 12 行）、`pi-file-write-guard/src/readkind.ts:1-25`（约 11 行）、`pi-auto/src/units/timer/store.ts:179-192`（约 10 行）。合计约 **80–100 行**。跑 `npm -w <pkg> run validate` + `bash tools/verify.sh`。
- **P2（收尾，跨包去重/迁 docs）**：环境变量/CLI/文件地图迁 `docs/` 或 README，扩展层与 core 重复说明合一（`pi-project-rules/bin/project-rules.mjs:2-13`、`pi-plugin-kit/index.mjs:688-721` 压缩规则段、`pi-mailbox/index.ts:1-38`、`pi-hub-client/index.mjs:1-23`）。合计约 **60–100 行**。必须同步文档真源并跑 `bash tools/verify.sh --tests` 与 docs 清单腿；若文档未同步则不落。
- 建议落地顺序：按包分批（一次一包、一包一 commit），先 P0 全仓跑通再进 P1；总计预计回收 **约 710 行（13.2% 注释、2.5% 总 LOC）**，区间 600–800 行。

## 矛盾 / 缺失证据

- 仓库内未发现关于注释规范/注释占比的既有硬门禁（`tools/verify.sh` 12 腿无注释计数腿）——因此「可删比例」是审计估算而非现有 CI 约束，需在落地批次用 diff 闸兜底。
- 分类带有判断成分：「历史/日期线索 352 行」是机检线索，不等于全部可删；其中事故 why 必须保留（已计入改写而非可删）。
- 样本仅统计源码（不含 test/ 与 node_modules）；测试内注释体量未纳入，未验证中文/英文注释的分布差异。
- 平均字符/行与 top 块字符数由 Python 脚本 trim 后统计，块边界以连续注释行为准；与 README 单行注释可能存在的极端长度差异属口径差异，不构成冲突。
