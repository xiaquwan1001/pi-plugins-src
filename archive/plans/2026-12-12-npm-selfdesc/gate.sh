#!/usr/bin/env bash
# npm 自解释门禁（2026-12-12）：判定单个自研包「在没有本机额外 prompt 的情况下」能否自解释。
#
# 用法：gate.sh <包目录名|路径>... | all
# 退出码：0 = 全绿；1 = 有 FAIL；3 = 全部 SKIP（没有 README / 没有 package.json）。
#
# 判据（与 PLAN.md 对齐）：
#   A 功能自述 + 公开安装方式      B env 开关有「变量｜默认｜关掉方式」表
#   C 边界/失败处置 + 状态路径写法  D 跨机型通用（无本机专有事实）
# E（description / README 首段 / promptGuidelines 三方一致）是人工判据，不在本门禁里。
#
# 反假绿：每条判据都要能在坏样本上变红——删掉 README 的 `pi install`、改掉 env 表头、
# 把 `~/` 换成 `/home/someone`、把 `PiliPlus` 塞进 CHANGELOG，必须分别打红 A/B/C/D。
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)          # -> ~/pi-plugins
ALLOW="$HERE/allow-undeclared-env.txt"

BANNED='PiliPlus|/home/[a-z]|/usr/bin/node|/Users/[a-z]'

fails=0
skips=0
passes=0

# 表头判定：必须有**第二列**是「默认」的表（任意表格行里出现一次「默认」不算，会把排障表误当 env 表）
has_env_table_header() {
	awk -F'|' '/^\|/ { c=$3; gsub(/[ \t*`]/,"",c); if (c == "默认" || c == "默认值" || c == "Default" || c == "default") found=1 } END { exit(found?0:1) }' "$1"
}

allowed_env() {
	local pkg=$1 var=$2
	[[ -f $ALLOW ]] || return 1
	grep -qE "^${pkg}[[:space:]]+${var}([[:space:]]|$)" "$ALLOW"
}

check_pkg() {
	local dir=$1
	local pkg readme own_fail=0 a b c d
	pkg=$(basename "$dir")
	readme="$dir/README.md"
	a=SKIP; b=SKIP; c=SKIP; d=PASS
	local notes=()

	if [[ ! -f $dir/package.json ]]; then
		printf 'SKIP %s：没有 package.json（不是 npm 包）\n' "$pkg"
		skips=$((skips + 1))
		return
	fi
	if [[ ! -f $readme ]]; then
		printf 'FAIL %s：缺 README.md\n' "$pkg"
		fails=$((fails + 1))
		return
	fi

	# ---- A：公开安装方式（或「本包不单独启用」声明）
	if grep -qE 'pi install [A-Za-z0-9@][A-Za-z0-9._@:/-]*' "$readme" \
		|| grep -qE 'npm (i|install) [A-Za-z0-9@]' "$readme" \
		|| grep -qE '不单独启用|作为依赖被|library-only|只能作为依赖' "$readme"; then
		a=PASS
	else
		a=FAIL
		notes+=('A：README 没有公开安装方式（`pi install npm:<name>` / `npm i <name>`），也没声明「本包不单独启用」')
	fi

	# ---- B：env 表（表头含「默认」+ 至少一行 `| `PI_` 开头），或「本包无 env 开关」声明
	# 代码里读到的 PI_* 变量必须出现在 README（allow-undeclared-env.txt 可登记例外，须写理由）。
	# 代码里**一个 env 都不读**的包，B 视为天然满足（不需要表）。
	local read_env=() missing=() var
	while IFS= read -r var; do
		[[ -z $var ]] && continue
		read_env+=("$var")
		grep -q "$var" "$readme" && continue
		allowed_env "$pkg" "$var" && continue
		missing+=("$var")
	done < <(grep -rhoE '\bPI_[A-Z0-9_]{3,}\b' "$dir" \
		--include='*.ts' --include='*.mjs' --include='*.js' \
		--exclude-dir=node_modules --exclude-dir=test --exclude-dir=tests \
		--exclude-dir=.pi 2>/dev/null | sort -u)

	if ((${#read_env[@]} == 0)); then
		b=PASS
	elif has_env_table_header "$readme" && grep -qE '^\|[[:space:]]*`?PI_[A-Z0-9_]+' "$readme"; then
		b=PASS
		if ((${#missing[@]})); then
			b=FAIL
			notes+=("B：表里没覆盖代码里读的 env：${missing[*]}")
		fi
	else
		b=FAIL
		notes+=('B：README 没有「变量｜默认｜关掉方式」表（表头要含「默认」，行首写 `PI_…`）')
		if ((${#missing[@]})); then
			notes+=("B：README 未提及代码里读的 env：${missing[*]}")
		fi
	fi

	# ---- C：边界/失败处置段 + 状态路径写法
	local has_bounds=0 has_path=0
	grep -qE '已知限制|限制|边界|失败|排障|故障|看哪里' "$readme" && has_bounds=1
	grep -qE '<agentDir>|~/\.|~/<|~/[A-Za-z]|无状态文件|不落盘|只读|不写任何文件' "$readme" && has_path=1
	if ((has_bounds && has_path)); then
		c=PASS
	else
		c=FAIL
		((has_bounds)) || notes+=('C：没有「已知限制 / 失败看哪里」段')
		((has_path)) || notes+=('C：没有状态/日志路径模板（写 `<agentDir>/state/…` 或 `~/…`，别用裸相对路径）')
	fi

	# ---- D：跨机型专有事实（README / CHANGELOG / docs 都算；测试夹具与 .pi/plans 不算）
	local hits
	hits=$(grep -rnE "$BANNED" "$dir" \
		--include='*.md' --exclude-dir=node_modules --exclude-dir=test --exclude-dir=tests --exclude-dir=.pi \
		2>/dev/null | head -8)
	if [[ -n $hits ]]; then
		d=FAIL
		notes+=("D：命中本机专有事实：")
		while IFS= read -r line; do notes+=("     $line"); done <<<"$hits"
	fi

	[[ $a == FAIL || $b == FAIL || $c == FAIL || $d == FAIL ]] && own_fail=1
	if ((own_fail)); then
		fails=$((fails + 1))
		printf 'FAIL %s：A=%s B=%s C=%s D=%s\n' "$pkg" "$a" "$b" "$c" "$d"
		local n
		for n in "${notes[@]}"; do printf '     - %s\n' "$n"; done
	else
		passes=$((passes + 1))
		printf 'PASS %s：A=%s B=%s C=%s D=%s\n' "$pkg" "$a" "$b" "$c" "$d"
	fi
}

targets=()
case ${1:-all} in
	all)
		for d in "$ROOT"/*/; do
			d=${d%/}
			[[ $d == "$ROOT" ]] && continue
			[[ -f $d/package.json ]] && targets+=("$d")
		done
		;;
	*)
		for arg in "$@"; do
			if [[ -d $arg ]]; then targets+=("$(cd "$arg" && pwd)")
			elif [[ -d $ROOT/$arg ]]; then targets+=("$ROOT/$arg")
			else printf 'SKIP %s：目录不存在\n' "$arg"; skips=$((skips + 1)); fi
		done
		;;
esac

printf '== npm 自解释门禁：%d 个包（root=%s）\n' "${#targets[@]}" "$ROOT"
for t in "${targets[@]}"; do check_pkg "$t"; done

printf '== 合计：PASS=%d FAIL=%d SKIP=%d\n' "$passes" "$fails" "$skips"
if ((fails > 0)); then exit 1; fi
if ((passes == 0)); then exit 3; fi
exit 0
