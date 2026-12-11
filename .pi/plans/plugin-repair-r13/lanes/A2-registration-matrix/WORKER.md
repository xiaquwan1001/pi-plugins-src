# A2 回报：注册面机检补 `registerTool(<var>)` 的 unresolved 兜底

改动（只这两个文件）
- `scripts/check-registration-matrix.mjs`：`scanSource` 里加 `const toolDynamic = /registerTool\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g`（与 `cmdDynamic` 同形）；新增 `toolNames()`——先复用 `dynamicNames()`（for-of 字面量数组 / `names: [...]` 表），再退一步看同文件里**调用点之前最近一处**声明给的名字（`const t = { name: "X" }` / `const t = makeTool("X")`）；都看不出 ⇒ `unresolved.push(\`${at(m.index)} registerTool(${m[1]}, …)\`)` ⇒ exit 1。首部注释同步。既有行的行数/顺序/输出格式未动。
- `scripts/check-registration-matrix-selftest.sh`：新增阴性控制 3a/3b（原「台账缺失 77」顺延为 4）。

读数（真跑）
- `node scripts/check-registration-matrix.mjs --check` → rc=0，`rows=76 packages=13 no-surface=2(pi-plugin-kit,mcp-stdio-server)`。
- `bash scripts/check-registration-matrix-selftest.sh` → rc=0，末行 `negative control ok（… registerTool 变量展不开 rc=1 unresolved+file:line / 同文件可解析 rc=0 且 rows 含该名字 …）`。
- 控制1 台账删行：rc=1 `FAIL extra pi-undo command undo @ pi-undo/extensions/undo.ts:127`。
- 控制2 源码多 tool：rc=1 `FAIL extra pi-undo tool phantom_tool @ pi-undo/extensions/undo.ts:171`。
- 控制3a `registerTool(toolDef)`（`toolDef = makeTool(process.argv[1])`）：rc=1 `FAIL unresolved pi-undo/extensions/undo.ts:172 registerTool(toolDef, …)`；同一份沙盒换 f082bb4 旧脚本 → rc=0 假绿（证明该负例真的在打新兜底）。
- 控制3b 同文件改成可解析（`const toolDef = { name: "phantom_declared_tool" }` + `for (const loopTool of ["phantom_loop_tool"])`）：`--write` rc=0 `rows=78`，台账出现 `pi-undo … tool phantom_declared_tool …:172`、`… phantom_loop_tool …:173`；随后 `--check` rc=0 `PASS … rows=78`。
- `bash .pi/plans/plugin-repair-r13/gate.sh --lane A` → `PASS A2 静态 rc=0`（A3 行仍 FAIL，是 A3 lane 未完成，不属本 lane）。
- `--write` 不引入台账变化：同一份工作树副本上，新脚本与 f082bb4 旧脚本的 `--write` 产物**逐字一致**；本 lane 结束时 `git diff -- .pi/responsibility/registration.tsv` 为空。

遗留风险
- 成员表达式形式 `registerTool(ctx.foo)` / `registerTool(this.foo)` 仍抓不到（正则与 `cmdDynamic` 同形，只认裸标识符）——按派单口径有意不扩，属 command 分支既有同款盲区。
- `declaredNames` 一类的窗口是 `{…name:…}` / `call("lit")` 且限 400 字符、只取调用点之前最近一处声明；多行巨型字面量或声明在后文的写法仍会落 unresolved（报红而非漏记）。
- 当前工作树含 A1/A3 lane 的并发改动，`--write` 会把 pi-mailbox / pi-reload-queue 的 `file:line` 列刷新（行号本就不作判据）。我已把台账恢复为 HEAD 状态；谁跑 `--write` 谁负责那几行的行号刷新。
