#!/usr/bin/env bash
# 生成「随包发布的非主 README 的 .md」清单（2026-12-12-closeout3 lane D3；
# 2026-12-12 从 `.pi/plans/2026-12-12-closeout3/` 晋升为常驻 `scripts/`，被
# `scripts/gate-docs.sh` source、由 `tools/verify.sh` 的一条腿执行。）
#
# 口径：对每个包，取 package.json 的 `files` 字段 ∩ 磁盘实际存在的 `.md`，
# 排除包根主 `README.md`；`CHANGELOG.md` 有意豁免（历史段，与
# ../2026-12-12-npm-selfdesc/gate.sh 只对它跑 D、以及
# ../2026-12-12-closeout2/GATE-V2-GAPS.md §4.2 的口径一致）。
#
# 用法：
#   docs-manifest.sh [--root DIR]      # 打印「包 | 相对路径」+ 总数
#   source docs-manifest.sh           # 取 manifest_rows / manifest_abs_files 函数
#
# 只新增、只读：不修改任何包内文件，不联网。

# manifest_rows <root> → 每行 "包<TAB>包内相对路径"，按包名/路径排序。
manifest_rows() {
	local root=$1 pkgdir pkg entries e f rel
	local -a found=()
	for pkgdir in "$root"/*/; do
		pkgdir=${pkgdir%/}
		pkg=${pkgdir##*/}
		[[ -f $pkgdir/package.json ]] || continue
		entries=$(python3 - "$pkgdir/package.json" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    data = json.load(fh)
files = data.get("files") or []
print("\n".join(str(x) for x in files))
PY
		) || continue
		while IFS= read -r e; do
			[[ -z $e ]] && continue
			if [[ -d $pkgdir/$e ]]; then
				while IFS= read -r f; do
					[[ -n $f ]] && found+=("$pkg"$'\t'"${f#"$pkgdir"/}")
				done < <(find "$pkgdir/$e" -type f -name '*.md' -not -path '*/node_modules/*' 2>/dev/null)
			elif [[ -f $pkgdir/$e && $e == *.md ]]; then
				found+=("$pkg"$'\t'"$e")
			fi
		done <<<"$entries"
	done
	if ((${#found[@]} == 0)); then
		return 0
	fi
	printf '%s\n' "${found[@]}" | sort -u | while IFS=$'\t' read -r pkg rel; do
		case $rel in
			README.md | CHANGELOG.md | */CHANGELOG.md) continue ;;
		esac
		printf '%s\t%s\n' "$pkg" "$rel"
	done
}

# manifest_abs_files <root> → 每个清单文件的绝对路径，一行一个。
manifest_abs_files() {
	local root=$1 pkg rel
	manifest_rows "$root" | while IFS=$'\t' read -r pkg rel; do
		printf '%s/%s/%s\n' "$root" "$pkg" "$rel"
	done
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
	set -uo pipefail
	root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)   # scripts/ -> 仓根（晋升后）
	while (($#)); do
		case $1 in
			--root)
				root=$(cd "$2" && pwd)
				shift 2
				;;
			*)
				printf '未知参数：%s\n' "$1" >&2
				exit 2
				;;
		esac
	done
	rows=$(manifest_rows "$root")
	count=0
	[[ -n $rows ]] && count=$(printf '%s\n' "$rows" | wc -l | tr -d ' ')
	printf '== 随包 .md 清单（package.json.files ∩ 磁盘，排除主 README.md / CHANGELOG.md）：%s 个（root=%s）\n' "$count" "$root"
	printf '包 | 相对路径\n'
	if ((${#rows} == 0)) || [[ -z $rows ]]; then
		printf 'SKIP：清单为空（0 个随包非主 README 的 .md）——没有任何可检查对象，不是 PASS\n'
		exit 3
	fi
	printf '%s\n' "$rows" | awk -F'\t' '{ printf "%s | %s\n", $1, $2 }'
	exit 0
fi
