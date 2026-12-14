# 研究：pi 生态是否接受「元包只声明 dependencies，自动拉取并加载多插件」

## 结论

**判定：(b) 技术上可做，但「自动加载」不成立——不支持自动，官方文档允许的只是「元包 + 显式 `./node_modules/<pkg>/...` 路径」这一手动形态。**

分三句话说清：

1. **「只写 dependencies 就会自动加载依赖包的 extensions/skills」= 不支持**。代码级证据：资源发现遍历显式跳过 `node_modules`，pi 从不去爬依赖树找资源。
2. **「元包 + 在 `pi` manifest 里逐条写 `./node_modules/<pkg>/...`」= 官方文档明文允许，且生态里已有 3 个真实发布者这么做**（@herbertgao/pi-extensions 26 条路径里 25 条指向 node_modules；pi-dent-agent 6 条里 5 条；@oisin-ee/oisinpi 3/3）。这是当前唯一可用的「元包」形态。
3. **「纯元包（pi manifest 为空）+ npm 层聚合」= 事实存在但 pi 侧不加载**：@agimon-ai/po 就是纯 `dependencies` 聚合器（`pi: null`，40+ 依赖），它只能在 npm 层聚合，pi 里装它等于装一个没有资源的包。

顺带纠正一个前提：**「0 个声明 dependencies」是方法学假象**，不是生态事实（见证据 5）。

## 证据

### 1. 官方文档：多包的唯一合法形态是「依赖 + node_modules 资源路径」· 直接证据 · 高置信

`docs/packages.md`（本机 1.10.0）：

> "Other Pi packages used as dependencies must be included in the published tarball and referenced through their `node_modules` resource paths."

同段还有一条硬约束，直接否掉「共享实例」式元包设想：

> "Installed packages load with separate module roots. Do not rely on two packages sharing one dependency instance or one package resolving another package's undeclared dependency."

文档对「一个包」的定义始终是「一组资源」，没有 bundle/umbrella/collection 概念（`grep -rn "meta package\|metapackage\|umbrella\|bundle of" docs/*.md` → 仅命中 "several resources belong together" 一句宣传语；`docs/quickstart.md:118` 也只写 "Install or distribute several resources | Pi package"）。

来源：`/home/xuqianhui/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent/docs/packages.md:3,96-104`

### 2. 代码级：资源发现遍历跳过 node_modules，不爬依赖 · 直接证据 · 高置信

```
$ sed -n '180,200p;248,262p' .../dist/core/package-manager.js
        for (const entry of entries) {
            if (entry.name.startsWith(".")) continue;
            if (skipNodeModules && entry.name === "node_modules") continue;   # L190
...
        for (const entry of dirEntries) {
            if (entry.name.startsWith(".")) continue;
            if (entry.name === "node_modules") continue;                      # L254
```

即：依赖包装进 `node_modules/` 后，对 pi 的约定式发现（`extensions/ skills/ prompts/ themes/`）完全不可见；唯一出口是 manifest 显式声明路径（`RESOURCE_TYPES = ["extensions","skills","prompts","themes"]`, L86）。这解释了本机实测「依赖被 npm 装好但 pi 不加载」的根因。

### 3. 生态实证：官方形态（node_modules 显式路径）确实有人在用 · 直接证据 · 高置信

取样：npm registry `keywords:pi-package` 前 500 个包，逐个拉 `latest` manifest（脚本见下）。

- 500 个包中 **182 个有运行时 dependencies**；
- 其中 **48 个依赖了至少一个「本身是 pi 包」的包**（即潜在的元包/家族包）；
- 这 48 个里 **20 个有自己的 `pi` manifest**，但**只有 3 个**把 manifest 指向 `./node_modules/...`：

| 包 | 指向 node_modules 的路径数 / 总路径数 |
|---|---|
| `@herbertgao/pi-extensions` | 25 / 26 |
| `pi-dent-agent` | 5 / 6 |
| `@oisin-ee/oisinpi` | 3 / 3 |

`@herbertgao/pi-extensions` 的 manifest 原文（`curl registry.npmjs.org/@herbertgao%2fpi-extensions/latest | jq .pi`）：

```json
"skills": [".../node_modules/@dietrichgebert/ponytail/skills", ".../node_modules/@herbertgao/pi-impeccable/skills", ".../node_modules/@herbertgao/pi-subagents/skills"],
"extensions": [".../node_modules/@dietrichgebert/ponytail/pi-extension/index.js", ".../node_modules/@herbertgao/sol-pi/src/sol-pi/index.ts", ... 25 条]
```

**结论**：元包不是没人做，而是**必须手写路径清单**——这正是「自动加载」缺失的表现：作者得把每个依赖的内部入口抄一遍，且依赖改名/移动就断（`pi-dent-agent` 甚至硬编码了 `./node_modules/pi-dent-purse/index.ts`）。

### 4. 反例：@agimon-ai/po 是纯元包，pi 侧零加载 · 直接证据 · 高置信

```
$ curl -s registry.npmjs.org/@agimon-ai%2fpo/latest | jq '{pi, deps:(.dependencies|keys|length)}'
"pi": null, "deps": 40+
```

它是 `@agimon-ai/po-*` 家族（60+ 包）的聚合器，但**没有 `pi` manifest**，也不写 node_modules 路径。按证据 1+2，装它在 pi 里不会加载任何 po-* 扩展资源。→ 「只声明 dependencies 的元包」在生态里存在，但**这是 npm 层的聚合，不是 pi 插件层的聚合**，不能当作「pi 支持元包自动加载」的证据。

### 5. 纠正前提：registry 搜索 API 不返回 dependencies，「0/250」是假象 · 直接证据 · 高置信

```
$ python3 -c '...keys of objects[0].package...'
['name','keywords','version','description','sanitized_name','publisher','maintainers','license','date','links']
objects with dependencies key: 0
```

`registry.npmjs.org/-/v1/search` 的结果对象**根本没有 `dependencies` 字段**，所以任何基于搜索 API 统计出的「0 个声明 dependencies」必然为 0，与事实无关。实际抽查：`pi-subagents` 有 5 个依赖、`pi-lens` 有 6 个、`@juicesharp/rpiv-todo` 依赖 `@juicesharp/rpiv-config`。**统计必须走 `/latest` packument，不能用 search API。**

### 6. 画廊：没有 metapackage / collection 分类，元包被当普通包平铺 · 直接证据 · 中高置信

`https://pi.dev/packages`（HTTP 200，207 KB）只有两个 section 标题：`Recently published`、`All packages`；首屏 50 张卡，`data-package-*` 只有 `card`/`date`/`link`/`path`/`search`/`types`，**无 category/facet/sort 控件**；全文 `collection` 出现 0 次，`bundle` 2 次（均在包描述文本里，非分类）。

元包详情页 `https://pi.dev/packages/@herbertgao/pi-extensions` 直接渲染原始 manifest：

> "Aggregate installer for HerbertGao-maintained Pi extensions." … "Types: extension, skill, theme … Dependencies 40 dependencies · 6 peers … Pi manifest JSON { "skills": ["./node_modules/..."], … }"

即画廊把元包**当普通多资源包展示**，靠 `pi-package` keyword 进目录，没有「集合页/家族页」概念。注意其自称 "installer"，但实际生效机制仍是证据 3 的显式路径，不是安装器 CLI。

### 7. 上游无「元包/umbrella」官方讨论 · 直接证据 · 中置信（依赖 GitHub 搜索召回）

GitHub issue/PR 搜索（`api.github.com/search/issues?q=repo:earendil-works/pi+...`）：

- `umbrella` → total 1，且是无关的 `ci(sync)` PR（#4518）；
- `meta-package` / `meta package` → total 72，命中全是 `_meta` 字段、缓存等无关 issue；
- `bundle` in:title → 24，全是 **JS bundle/打包体积**语义（#12827、#9863、#11518），与「插件捆绑包」无关；
- 未找到任何「自动从 dependencies 加载扩展资源」的 feature request 或维护者表态。

即：**官方从未提出 meta package 概念**，谈不上「支持」或「明确禁止」——只有 packages.md 那句「需要显式 node_modules 路径」的间接规定。

### 8. 已知坑（与本机实测「双载」同源）· 直接证据 + 推断 · 中置信
- #8092 `...pnpm (jiti + isolated node_modules layout)` — 隔离式 node_modules 布局下路径解析会失败，元包的 `./node_modules/...` 在 pnpm 用户机上尤其脆。
- #9817 `...entry is declared via package.json main/exports` — 依赖包用 `exports` 声明入口时手写路径更易踩空（对应本机「退化把包根目录当扩展 → Cannot find module」）。
- #12493 — 宿主包物理副本的告警机制存在，但**只针对 host-provided 包**；同版本第三方包的双份副本（本机实测双载）不在其覆盖范围，属推断。

### 9. 生态家族的分发形态：几乎全是「每包一个」或「单包自带多资源」· 直接证据 · 高置信

```
$ npm view <pkg> version dependencies keywords --json
@juicesharp/rpiv-todo  deps={@juicesharp/rpiv-config}, pi.extensions=["./index.ts"]        # 单包一扩展；rpiv-config 是共享库，无 pi-package keyword
@juicesharp/rpiv-pi    deps={@juicesharp/rpiv-config}, pi={skills:["./skills"],extensions:["./extensions"]}  # 单包自带 30 skills + 多扩展
pi-subagents           deps={jiti,yaml,acorn,undici,@js-temporal/polyfill}                 # 单包，依赖全是运行时库
pi-lens                deps={js-yaml,pidusage,minimatch,@ast-grep/*,vscode-jsonrpc}         # 单包，依赖全是运行时库
pi-farm                deps=none                                                           # 单包零依赖
@agimon-ai/po-*        po-core→{po-mesh,po-logsink,po-web-security} 等：家族按 npm 包拆分，靠 @agimon-ai/po 聚合
```

`@juicesharp/rpiv-*`（119 个 scope 包）与 `@agimon-ai/po-*` 是「一个功能一个包 + 用户自己装想要的那几个」；`pi-subagents`/`pi-lens`/`pi-farm` 是「单包自带多资源」；**没有一个依赖「装一个就自动出全部资源」的元包**。

## 替代形态与代价

| 形态 | 机制 | 代价 |
|---|---|---|
| **A. 单包多资源**（pi-subagents / rpiv-pi 路线） | 一个 npm 包内 `extensions/` + `skills/` + `prompts/`，manifest 可选 | 发布原子化、无重复加载、跨平台稳；代价：不能按需只装子集，包体积大（rpiv-pi 13 MB / @herbertgao 13 MB），单体升级 |
| **B. 元包 + 显式 `./node_modules/<pkg>/...` 路径**（官方文档唯一允许的多包形态，3 个真实样本） | dependencies 拉包 + manifest 逐条写内部入口 | 能用且已验证；代价：**每条路径手抄**（@herbertgao 抄了 25 条），依赖内部文件结构变动即断（#9817/#8092），与单独安装同名包并存时**双载**（本机实测，pi 按声明源而非 realpath 去重），pnpm 隔离布局易失败，无「自动」可言 |
| **C. 目录型 entry 包** | 一个包内多个入口文件，manifest 用 glob 列出 `./collection/*.ts`（@saifymatteo/pi-extensions 34 条） | 最稳、最省心；代价：**必须 vendored 全部代码**，无法复用上游版本，体积与维护成本高 |
| **D. 安装器 CLI** | 包本身不是 pi 包，提供 `npx` 命令去 `pi install` 各子包 | 用户拿到的是**多条独立 installed 记录**，`pi list` 可见、可单独升级/卸载，天然避免双载；代价：不是声明式，CI/无网环境难，需要额外一步，且用户可跳过导致状态漂移 |

**推荐**：若目标是「一条命令装一套」，用 **D（安装器 CLI）** 把多条 `pi install` 串起来；若目标是「一个包带一套」，用 **A 或 C**。**不要**采用「纯 dependencies 元包」（@agimon-ai/po 那种），它在 pi 里零加载；也不建议大规模用 B，除非子包数量 ≤3。

## 矛盾 / 缺失证据
- **矛盾（已澄清）**：任务给的「250 个包 0 个声明 dependencies」与 registry 实测冲突。原因已定：npm search API 不返回 dependencies 字段（证据 5）。实测 182/500 有依赖。
- **矛盾（真矛盾，未解决）**：`@herbertgao/pi-extensions` 画廊描述称 "Aggregate **installer**"，但其 `pi` manifest 是 25 条 node_modules 路径（元包形态，非 installer CLI）。描述与实现不一致，无法判断作者是否另有 install 脚本（未读其 repo）。
- **缺失**：没有官方对「元包」的明确赞成/反对表态（证据 7 是搜索召回层面的「没找到」，不等于「不存在」，GitHub 搜索 API 对中文/长尾文本召回有限）。
- **缺失**：未验证元包在 Windows / pnpm / 离线场景下的实际加载率（只有 issue 层面的间接证据 #8092）。
- **未做**：未逐一核查全部 500 个包的手写路径正确性；48 个「依赖 pi 包」的父包里 17 个无 manifest，其真实用途（共享库 vs 元包）未判定，可能低估元包数量。

## 可靠度自评
- 结论 1（不支持自动加载）：高 —— 文档原句 + 代码跳过 node_modules 双重直接证据。
- 结论 2（显式路径形态被允许且已有人用）：高 —— 文档原句 + 3 个可复现的 registry manifest。
- 结论 3（画廊无集合概念）：中高 —— 静态抓取单页，未验证是否 JS 动态加载分类。
- 「生态无元包」这类否定性陈述：中 —— 取样 500（registry 报 keyword 命中 15358，但 npm 关键词召回噪声大）。
