#!/usr/bin/env bash
# check-registration-matrix 的阴性控制：证明 `--check` 的红是**因为漂移**，不是因为脚本永远绿或永远红。
#
# 做法：把仓源（去掉 node_modules/.git/test/docs/archive）摊到临时目录，造四个独立副本：
#   1) 台账删一行  → 必须 rc=1，且 stderr 里点到那条 `FAIL missing …`（含缺的名字）
#   2) 源码多一个 tool → 必须 rc=1，且 stderr 里点到 `FAIL extra …`（含新名字 + file:line）
#   3) `registerTool(<var>)` 的变量展不开 → 必须 rc=1，且 stderr 里点到 `FAIL unresolved …file:line`；
#      随后同文件改成可静态看出的形式 → 必须 rc=0，且 rows 里真的出现该名字（防「一律报红」冒充修好）
# 另加基线控制：未改的副本必须 rc=0（否则副本本身坏了，上面几条红也证明不了判据）；
# 台账整份缺失必须诚实 SKIP(77)。
#
# 用法：bash scripts/check-registration-matrix-selftest.sh
# 退出码：0 各条控制全符合预期（末行 `negative control ok`）/ 1 有不符合 / 77 前置不成立（无 node/tar 等）。
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

fail() { printf 'FAIL %s\n' "$1" >&2; exit 1; }

command -v node >/dev/null 2>&1 || { echo "SKIP 无 node" >&2; exit 77; }
command -v tar >/dev/null 2>&1 || { echo "SKIP 无 tar" >&2; exit 77; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# 摊一份源（不拷 node_modules/.git/test/docs/archive：判据只读源码与清单，副本越小越快）。
mkdir -p "$TMP/base"
tar -C "$ROOT" -cf - \
	--exclude='./node_modules' --exclude='*/node_modules' \
	--exclude='./.git' --exclude='*/.git' \
	--exclude='./archive' --exclude='*/test' --exclude='*/docs' \
	. | tar -C "$TMP/base" -xf - || fail "副本拷贝失败"

chk_rc() { # <名字> <期望 rc> <实际 rc>
	if [ "$3" -ne "$2" ]; then fail "$1: 期望 rc=$2，实际 rc=$3"; fi
}
chk_out() { # <名字> <输出文件> <必须出现的正则>
	grep -qE "$3" "$2" || fail "$1: 输出里没看到 /$3/（见 $2）"
}

# 基线：副本未改 ⇒ 必须绿，否则两条漂移控制证明不了任何事。
cp -a "$TMP/base" "$TMP/case0"
node "$TMP/case0/scripts/check-registration-matrix.mjs" --check >"$TMP/case0.out" 2>&1
rc=$?
chk_rc "基线副本" 0 "$rc"
chk_out "基线副本" "$TMP/case0.out" '^PASS registration-matrix'

# 阴性控制 1：台账删一行（源里有、台账没有）。
cp -a "$TMP/base" "$TMP/case1"
grep -v $'^pi-undo\t.*\tcommand\tundo\t' "$TMP/case1/.pi/responsibility/registration.tsv" >"$TMP/case1/.pi/responsibility/registration.tsv.new"
mv "$TMP/case1/.pi/responsibility/registration.tsv.new" "$TMP/case1/.pi/responsibility/registration.tsv"
node "$TMP/case1/scripts/check-registration-matrix.mjs" --check >"$TMP/case1.out" 2>&1
rc=$?
chk_rc "台账删一行" 1 "$rc"
chk_out "台账删一行" "$TMP/case1.out" 'FAIL extra +pi-undo command undo @ pi-undo/extensions/undo\.ts:[0-9]+'

# 阴性控制 2：源码多一个 tool（台账没有）。
cp -a "$TMP/base" "$TMP/case2"
printf '\nexport function phantom(pi: any): void {\n\tpi.registerTool({ name: "phantom_tool" });\n}\n' >>"$TMP/case2/pi-undo/extensions/undo.ts"
node "$TMP/case2/scripts/check-registration-matrix.mjs" --check >"$TMP/case2.out" 2>&1
rc=$?
chk_rc "源码多一个 tool" 1 "$rc"
chk_out "源码多一个 tool" "$TMP/case2.out" 'FAIL extra +pi-undo tool phantom_tool @ pi-undo/extensions/undo\.ts:[0-9]+'

# 阴性控制 3a：`registerTool(<var>)` 的变量在文件内静态解析不出 ⇒ 必须 unresolved 报红（不许静默漏成假绿）。
cp -a "$TMP/base" "$TMP/case3"
UNDO3="$TMP/case3/pi-undo/extensions/undo.ts"
printf '\nexport function phantomDynamic(pi: any): void {\n\tconst toolDef = makeTool(process.argv[1]);\n\tpi.registerTool(toolDef);\n}\n' >>"$UNDO3"
node "$TMP/case3/scripts/check-registration-matrix.mjs" --check >"$TMP/case3a.out" 2>&1
rc=$?
chk_rc "registerTool 变量展不开" 1 "$rc"
chk_out "registerTool 变量展不开" "$TMP/case3a.out" 'FAIL unresolved +pi-undo/extensions/undo\.ts:[0-9]+ registerTool\(toolDef, …\)'

# 阴性控制 3b：同文件改成可静态看出的两种写法（声明字面量 / for-of 字面量数组）
#   ⇒ 必须 rc=0，且 --write 出来的台账里真有这两个名字（证明新分支不是「一律报红」）。
cp "$TMP/base/pi-undo/extensions/undo.ts" "$UNDO3"
printf '\nexport function phantomDynamic(pi: any): void {\n\tconst toolDef = { name: "phantom_declared_tool", description: "x" };\n\tpi.registerTool(toolDef);\n\tfor (const loopTool of ["phantom_loop_tool"]) pi.registerTool(loopTool);\n}\n' >>"$UNDO3"
node "$TMP/case3/scripts/check-registration-matrix.mjs" --write >"$TMP/case3b.write.out" 2>&1
rc=$?
chk_rc "registerTool 变量可解析(--write)" 0 "$rc"
grep -q $'^pi-undo\t[^\t]*\ttool\tphantom_declared_tool\t' "$TMP/case3/.pi/responsibility/registration.tsv" || fail "registerTool 变量可解析: 台账 rows 里没有 phantom_declared_tool"
grep -q $'^pi-undo\t[^\t]*\ttool\tphantom_loop_tool\t' "$TMP/case3/.pi/responsibility/registration.tsv" || fail "registerTool 变量可解析: 台账 rows 里没有 phantom_loop_tool"
node "$TMP/case3/scripts/check-registration-matrix.mjs" --check >"$TMP/case3b.out" 2>&1
rc=$?
chk_rc "registerTool 变量可解析" 0 "$rc"
chk_out "registerTool 变量可解析" "$TMP/case3b.out" '^PASS registration-matrix rows=[0-9]+'

# 阴性控制 3c：既不是对象字面量、也不是裸标识符的形状（`makeTool("x")` / `reg.tool`）
#   ⇒ 同样必须 unresolved 报红。旧脚本（f082bb4）在这两种形状上静默漏（rc=0 假绿）。
cp -a "$TMP/base" "$TMP/case3c"
printf '\nexport function phantomShape(pi: any): void {\n\tpi.registerTool(makeTool("x"));\n\tpi.registerTool(reg.tool);\n}\n' >>"$TMP/case3c/pi-undo/extensions/undo.ts"
node "$TMP/case3c/scripts/check-registration-matrix.mjs" --check >"$TMP/case3c.out" 2>&1
rc=$?
chk_rc "registerTool 非裸标识符形状" 1 "$rc"
chk_out "registerTool 非裸标识符形状" "$TMP/case3c.out" 'FAIL unresolved +pi-undo/extensions/undo\.ts:[0-9]+ registerTool\(makeTool'
chk_out "registerTool 非裸标识符形状" "$TMP/case3c.out" 'FAIL unresolved +pi-undo/extensions/undo\.ts:[0-9]+ registerTool\(reg\.tool'

# 阴性控制 4：台账整份缺失 ⇒ 诚实 SKIP(77)，不许静默 PASS。
cp -a "$TMP/base" "$TMP/case4"
rm -f "$TMP/case4/.pi/responsibility/registration.tsv"
node "$TMP/case4/scripts/check-registration-matrix.mjs" --check >"$TMP/case4.out" 2>&1
rc=$?
chk_rc "台账缺失" 77 "$rc"
chk_out "台账缺失" "$TMP/case4.out" '^SKIP registration-matrix'

printf 'negative control ok（基线 rc=0 / 台账删行 rc=1 missing+file:line / 源码多 tool rc=1 extra+file:line / registerTool 变量展不开 rc=1 unresolved+file:line / 同文件可解析 rc=0 且 rows 含该名字 / 非裸标识符形状 rc=1 unresolved / 台账缺失 rc=77 SKIP）\n'
