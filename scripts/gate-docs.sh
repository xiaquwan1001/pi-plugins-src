#!/usr/bin/env bash
# gate-docs — 把 POLICY 的 A/B/C 判据套到「随包发布的非主 README 的 .md」上。
#
# 清单来源：同目录 docs-manifest.sh（package.json.files ∩ 磁盘，不手抄）。
# 位置：`scripts/gate-docs.sh`，由 `tools/verify.sh` 的一条腿执行（三态对齐 gate-lib：0/1/77）。
# 判据口径：A/B/C 三腿原文在 `docs/` 与本脚本头注释里（对象 = 随包发布的非主 README 的 .md），
#   B 的「文档默认值与 src 真值一致」与 E 的「description/README/promptGuidelines 三方一致」是人工判据，不在本门禁内。
#   A 前置条件明确：文件里提到需要外部命令/宿主配置文件（systemctl/journalctl/systemd-run/
#     loginctl/mcp.json/@earendil-works/、本包之外的 mailbox-send）时，必须声明怎么装/需要什么
#     （「前置/依赖/需要/要求/Prerequisite」行，或 `pi install` / `npm i -g` 之类安装命令）。
#   B env 默认值（弱判据，可机检）：文件提到的每个具体 `PI_*` 变量，必须在某个随包文档或主
#     README 里有默认值（表格首格或含「默认」的行）。`PI_X_*` 这类前缀通配按通配跳过。
#     「文档里的默认值/行为与 src 真值是否一致」是人工判据，**不在本门禁里**（见输出脚注）。
#   C 路径写法：不允许裸相对路径（`state/…`、`logs/…`、`inbox/…` 等必须锚到
#     `<agentDir>/`、`<root>/`、`~/` 或已定义变量），也不允许本机绝对路径 / 本机安装副产物。
# E（三方一致）是人工判据，不在此门禁。
#
# 退出码：0 = 全绿；1 = 有缺口（FAIL）；77 = 清单为空（无可检查对象，SKIP，**不是 PASS**）。
#
# 反假绿：三个判据各有坏样本 —— 删掉「## 前置」段会打红 A；把某变量从所有 README 表里删掉会
# 打红 B；把 `<agentDir>/state/` 改成 `state/` 会打红 C。

set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)   # scripts/ -> 仓根
LIST_ONLY=0

while (($#)); do
	case $1 in
		--list) LIST_ONLY=1 ;;
		--root)
			ROOT=$(cd "$2" && pwd)
			shift
			;;
		--help | -h)
			sed -n '2,3p' "${BASH_SOURCE[0]}"
			exit 0
			;;
		*)
			printf '未知参数：%s\n' "$1" >&2
			exit 2
			;;
	esac
	shift
done

# shellcheck source=docs-manifest.sh
source "$HERE/docs-manifest.sh"

BANNED_LOCAL='(/home/[a-z]|/Users/[a-z]|/usr/bin/node|~/\.pi/agent/bin/|C:\\Users)'
# 裸相对路径：子目录名前一个字符不是锚点（`/`、`~`、`<`、`$`、变量/单词字符）。
BARE_SUBDIR='(^|[^A-Za-z0-9_<>$~/.-])(state|logs|inbox|inbox-queue|inbox-queue-read|outbox|presence|uploads|delivered|expired|drafts)/'
# 已知状态文件名，裸写同样读不出根。
BARE_STATEFILE='(^|[^/~$A-Za-z0-9_<>.-])session-<[A-Za-z]+>\.json'
SIGNAL_RE='mcp\.json|systemctl|journalctl|systemd-run|loginctl|@earendil-works/'
PREREQ_RE='^[[:space:]]*(#+[[:space:]]*)?([0-9]+[.)]|[-*])?[[:space:]]*(前置|前置条件|依赖|需要|要求|Prerequisite|Prerequisites)'
INSTALL_RE='pi install|npm (i|install) -g|npm (i|install) --global'

# 收集「有被文档化的默认值」的变量名（扫随包文档 + 所有包主 README）。
documented_env_vars() {
	local f
	{
		manifest_abs_files "$ROOT"
		for f in "$ROOT"/*/README.md; do [[ -f $f ]] && printf '%s\n' "$f"; done
	} | while IFS= read -r f; do
		[[ -f $f ]] || continue
		awk -F'|' '/^\|/ {
			c = $2; gsub(/[ \t*`]/, "", c)
			if (c ~ /^PI_[A-Z0-9_]+$/) print c
		}' "$f"
		grep -E '默认' "$f" 2>/dev/null | grep -oE 'PI_[A-Z0-9_]+' || true
	done | sort -u
}

list_rows=$(manifest_rows "$ROOT")
total=0
[[ -n $list_rows ]] && total=$(printf '%s\n' "$list_rows" | wc -l | tr -d ' ')

if ((LIST_ONLY)); then
	printf '== 随包 .md 清单（package.json.files ∩ 磁盘，排除主 README.md / CHANGELOG.md）：%s 个（root=%s）\n' "$total" "$ROOT"
	printf '包 | 相对路径\n'
	if ((total == 0)); then
		printf 'SKIP：清单为空（0 个随包非主 README 的 .md）——没有任何可检查对象，不是 PASS\n'
		exit 77
	fi
	printf '%s\n' "$list_rows" | awk -F'\t' '{ printf "%s | %s\n", $1, $2 }'
	exit 0
fi

printf '== 随包文档门禁 A/B/C：%s 个文件（root=%s）\n' "$total" "$ROOT"
if ((total == 0)); then
	printf 'SKIP：清单为空（0 个随包非主 README 的 .md）——没有任何可检查对象，不是 PASS\n'
	printf '      （原因：各包 package.json.files 未声明 .md，或目录里没有 .md；本门禁不会把空夹具当 PASS）\n'
	exit 77
fi

defaulted=$(documented_env_vars)

fails=0
passes=0
a_hits=0
b_hits=0
c_hits=0

check_file() {
	local pkg=$1 rel=$2 f=$3
	local own_fail=0 a=PASS b=PASS c=PASS
	local notes=()
	local signals=""

	signals=$(grep -oE "$SIGNAL_RE" "$f" 2>/dev/null | sort -u | tr '\n' ' ')
	if [[ $pkg != pi-mailbox ]] && grep -q 'mailbox-send' "$f"; then
		signals+="mailbox-send "
	fi
	if [[ -n $signals ]]; then
		if grep -qE "$PREREQ_RE" "$f" || grep -qE "$INSTALL_RE" "$f"; then
			:
		else
			a=FAIL
			a_hits=$((a_hits + 1))
			notes+=("A：提到外部前置（${signals% }）却没有「前置/依赖/需要」声明，也没有安装命令（pi install … / npm i -g …）")
		fi
	fi

	local v
	while IFS= read -r v; do
		[[ -z $v ]] && continue
		if [[ ${v: -1} == _ ]]; then
			notes+=("B：${v}* 是前缀通配（不是具体变量），按通配跳过——请人工确认它指向的变量已被文档化")
			continue
		fi
		grep -qxF "$v" <<<"$defaulted" && continue
		b=FAIL
		b_hits=$((b_hits + 1))
		notes+=("B：提到的 ${v} 在随包文档与主 README 里都没有默认值（表格首格或含「默认」的行）")
	done < <(grep -oE 'PI_[A-Z0-9_]+' "$f" | sort -u)

	local hits
	hits=$(grep -nE "$BANNED_LOCAL" "$f" | head -4)
	if [[ -n $hits ]]; then
		c=FAIL
		c_hits=$((c_hits + 1))
		notes+=('C：命中本机绝对路径 / 本机安装副产物：')
		while IFS= read -r l; do notes+=("     $l"); done <<<"$hits"
	fi
	hits=$(grep -nE "$BARE_SUBDIR" "$f" | head -6)
	if [[ -n $hits ]]; then
		c=FAIL
		c_hits=$((c_hits + 1))
		notes+=('C：裸相对路径（子目录名没锚到 `<agentDir>`/`<root>`/`~/`/变量）：')
		while IFS= read -r l; do notes+=("     $l"); done <<<"$hits"
	fi
	hits=$(grep -nE "$BARE_STATEFILE" "$f" | head -4)
	if [[ -n $hits ]]; then
		c=FAIL
		c_hits=$((c_hits + 1))
		notes+=('C：裸状态文件名（没写根，读者无法定位）：')
		while IFS= read -r l; do notes+=("     $l"); done <<<"$hits"
	fi

	# C-锚：用到锚名（<root>/<stateDir>/<agentDir>/…）就必须在同一文件里有定义行（含默认值或「相对」口径）。
	# 2026-12-12 事故形态：锚名写错（<root> 默认 <agent dir>/mailbox，而 outbox 其实挂在 <stateDir> 下）
	# 判据只看「有没有锚」时照样绿灯——这里补一道「锚名必须被定义」。
	local anchors anchor undef=()
	# 只认「被当路径前缀用」的锚（`<root>/…`），JSON 模板占位符（`<file>`、`<key>`…）不算
	anchors=$(grep -oE '<[A-Za-z][A-Za-z0-9]*>/' "$f" 2>/dev/null | tr -d '/' | sort -u)
	while IFS= read -r anchor; do
		[[ -z $anchor ]] && continue
		grep -F "$anchor" "$f" | grep -qE '默认|相对|= *[`~<]' || undef+=("$anchor")
	done <<<"$anchors"
	if ((${#undef[@]})); then
		c=FAIL
		c_hits=$((c_hits + 1))
		notes+=("C-锚：用了锚名但同文件里找不到带默认值/口径的定义行：${undef[*]}（例：\`<root>\` = 信箱根，默认 <agent dir>/mailbox）")
	fi

	[[ $a == FAIL || $b == FAIL || $c == FAIL ]] && own_fail=1
	if ((own_fail)); then
		fails=$((fails + 1))
		printf 'FAIL %s/%s：A=%s B=%s C=%s\n' "$pkg" "$rel" "$a" "$b" "$c"
		local n
		for n in "${notes[@]}"; do printf '     - %s\n' "$n"; done
	else
		passes=$((passes + 1))
		printf 'PASS %s/%s：A=%s B=%s C=%s\n' "$pkg" "$rel" "$a" "$b" "$c"
	fi
}

while IFS=$'\t' read -r pkg rel; do
	[[ -z $pkg ]] && continue
	check_file "$pkg" "$rel" "$ROOT/$pkg/$rel"
done <<<"$list_rows"

printf '== 合计：PASS=%d FAIL=%d（清单 %d）\n' "$passes" "$fails" "$total"
printf '== 机检抓到的缺口：A=%d B=%d C=%d\n' "$a_hits" "$b_hits" "$c_hits"
printf '== 人工判据（不在本门禁）：B 的「文档默认值/行为与 src 真值一致」、E 的「package.json / README 首段 / promptGuidelines 三方一致」\n'

if ((fails > 0)); then exit 1; fi
exit 0
