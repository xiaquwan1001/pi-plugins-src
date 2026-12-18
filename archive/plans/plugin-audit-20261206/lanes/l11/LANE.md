# l11 — pi-file-write-guard：修 REVIEW p1-2（l4 引入的安全回归）

**修了什么**：`src/bashgate.ts` 的重定向判据先判「目标能否静态解析」——含 `~`/`$`/反引号/`*`/`?`/`[` 的目标由 shell 展开，展开前解析成的 `<cwd>/~/…` 不是落点、`exists()` 必假 ⇒ 旧的「不存在就放行」把 `echo hi > ~/.bashrc`、`> $HOME/.bashrc` 整条放过（复核 before/after：`{kind:redirect}` → `undefined`）。现在命中元字符即返回 mutation（fail-closed），**再**走 tmpdir / 不存在两条豁免；可静态解析的新文件与临时文件照旧放行。`README.md` / `README.zh-CN.md` 的豁免段补了这条前提。
**用例**：`test/bashgate.test.ts` +2 条 —— 阳性 `flags redirect targets the shell must expand`（`~/.bashrc`、`>> ~/.bashrc`、`~/.ssh/authorized_keys`、`$HOME`、`${HOME}`、`$(mktemp)`、反引号、`*.json`、`src/?oo.ts`、`src/[ab].ts`、tmpdir 里的 `wg-*.log`）；阴性 `keeps allowing statically resolvable new-file and temp-dir targets`（`> fresh-out.txt`、`>> fresh-out.txt`、`$TMPDIR/wg-l11-scratch.log`）。既有「既有非 tmp 文件仍检出」「tmp 目录放行」用例一字未改。
**改坏实测**：`cp` 备份后把守卫行换成注释 ⇒ `npx vitest run test/bashgate.test.ts` 红（`~/.bashrc` 得 `undefined`），探针脚本逐条打点：9 条展开型全部 `undefined`、阴性目标仍 `undefined`；`cp` 还原 ⇒ 9 条全 `redirect`/`append_redirect`、阴性仍 `undefined`，`npm run check` 复绿。
**gate**：`timeout -k 5 600 npm run check` exit 0（tsc + 68/68，l4 时 66）；`timeout -k 5 60 bash .pi/plans/plugin-audit-20261206/gate.sh --lane l11` exit 0（pass=2 fail=0 skip=1，tests 项按 lane 表 SKIP）。输出尾巴 3 行：
```
   Duration  390ms (transform 355ms, setup 0ms, collect 466ms, tests 59ms, environment 1ms, prepare 785ms)
      Tests  68 passed (68)
PASS bounds:l11:pi-file-write-guard     commits=1 files=4
```
**commit**：`c455a0d fix(l11): bash 重定向目标需 shell 展开时按变异处理（~/$VAR/glob fail-closed）`（4 文件：src/bashgate.ts、test/bashgate.test.ts、README.md、README.zh-CN.md；工作区干净，ahead=3）
**未决项**：① 引号包住的展开型目标（`echo hi > "$HOME/.bashrc"`）仍被 `maskQuoted` 抹掉而漏检——与 l4 遗留②同一条，属 0.3.1 起的既存洞，需先决定「抹引号是否保留目标 token」再改，本 lane 未扩面。② `> $TMPDIR/x.log` 现在会被标记（fail-closed 的代价），写死临时路径可绕过噪声。③ 反引号/`$(…)` 里的 `>` 仍不解析，命令替换不做静态分析。④ 版本号 / CHANGELOG / tag 由 L0 收口，本 lane 未动。
