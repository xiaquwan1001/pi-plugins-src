# LANE A2：注册面机检不漏 `registerTool(<var>)`

父计划：`/home/xuqianhui/pi-plugins/.pi/plans/plugin-repair-r13/PLAN.md`（§1 A2 / §2 行 A2）
仓：`/home/xuqianhui/pi-plugins`。基线 `f082bb4`。

## 问题（已复核）

`scripts/check-registration-matrix.mjs:177-196`：
- `registerCommand` 有两条分支：字面量 + `cmdDynamic`（变量名 → `dynamicNames()` 解析；解析不出来就 push 到 `unresolved` ⇒ 机检报红）；
- `registerTool` **只有字面量一条正则**，`:180` 的 `registerTool\(\s*\{` 遇到 `registerTool(toolDef)` / `registerTool(makeTool())` 直接**静默漏掉** ⇒ 注册面台账缺行却仍 `rc=0`（假绿）。

仓内源码现状：`grep -rn 'registerTool(' --include=*.ts pi-*` 只有测试 mock 一处变量形式，所以本次修好**不产生台账变更**（rows 仍 76）。

## 只许改这些文件

- `scripts/check-registration-matrix.mjs`
- `scripts/check-registration-matrix-selftest.sh`
- 禁改：`.pi/responsibility/registration.tsv`（除非新兜底真的在源码里命中未解析形式 —— 那要先把该形式解析出来，不许靠删行）、`registry.tsv`、`package-lock.json`、`pi-mailbox/**`（A1 lane）、`pi-plugin-kit/**` 与 `pi-auto/**`（A3 lane）

## 实现要求

1. 加 `const toolDynamic = /registerTool\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g`（与 `cmdDynamic` 同形；**变量名必须是 `toolDynamic`** —— gate.sh 按这个名字做静态不变量），解析逻辑复用 `dynamicNames()`；
2. 解析不出名字 ⇒ `unresolved.push(`${at(m.index)} registerTool(${m[1]}, …)`)`（与 command 同策略，带 `file:line`），`unresolved` 非空即 exit 1；
3. 解析得出（如 `const tool = {name:"x",…}`、`const tool = makeTool("x")` 这类能静态看出的）⇒ 正常进 rows；
4. 别改既有行数/顺序/输出格式（`--write` 重生成必须仍与现状逐字一致：`node scripts/check-registration-matrix.mjs --write` 后 `git diff --stat` 里 `.pi/responsibility/registration.tsv` 不许有变化）。

## selftest 负例（必须真跑出读数）

`scripts/check-registration-matrix-selftest.sh` 现有「台账删一行」「源码多一个 tool」两条负例；**加第三条**：临时沙盒里造一个扩展文件写 `registerTool(toolDef)`，其中 `toolDef` 在文件内**无法静态解析**（如从 `make(process.argv[1])` 来）⇒ 机检必须 exit 1 且 stderr 点到 `file:line`；随后同文件改成可解析形式 ⇒ 必须 exit 0 且 rows 里出现该名字（防止把「一律报红」当修好）。

## 完成判据

```bash
cd /home/xuqianhui/pi-plugins
node scripts/check-registration-matrix.mjs --check      # rc=0，rows=76 packages=13
bash scripts/check-registration-matrix-selftest.sh      # 打印 negative control ok（含新第三条），rc=0
bash .pi/plans/plugin-repair-r13/gate.sh --lane A       # A2 行 PASS
```

回报 ≤20 行：改动、三条负例各自读数（exit code + 命中的 file:line）、`--write` 后台账 diff 为空、遗留风险。不要提交、不升版本。
