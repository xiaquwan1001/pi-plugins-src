#!/usr/bin/env bash
# 门禁：网关删 mailbox 投递 + pi-mailbox 名册卫生（2026-12-07）
#   用法: gate.sh [--lane A|S|all]
#   退出: 0 全过 / 1 有 FAIL / 77 该 lane 全 SKIP（诚实跳过）
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SLUG="$ROOT/.pi/plans/wechat-mailbox-retire-20261207"
LANE="all"
while [ $# -gt 0 ]; do
	case "$1" in
		--lane) LANE="${2:-all}"; shift 2 ;;
		-h|--help) sed -n '2,5p' "$0"; exit 0 ;;
		*) echo "unknown arg: $1" >&2; exit 2 ;;
	esac
done
# shellcheck source=../../../scripts/gate-lib.sh
source "$ROOT/scripts/gate-lib.sh"
GATE_LOG_PREFIX="wxmbx"
cd "$ROOT" || { bad "cd" "$ROOT"; finish; }

run_lane() { [ "$LANE" = "all" ] || [ "$LANE" = "$1" ]; }

if run_lane A; then
	sec 1 "A 静态不变量"
	notgrep "A1 网关无 mailbox 写入符号" 'deliverInbox|writePending|drainPending|findPidForSlug|deliveryModeOf|drainDelivered' pi-wechat-gateway/src
	notgrep "A2 网关不再 import mailbox.ts" 'from "\./mailbox\.ts"' pi-wechat-gateway/src
	chk "A3 src/mailbox.ts 已删除" test ! -e pi-wechat-gateway/src/mailbox.ts
	notgrep "A4 模板无 PI_WECHAT_DELIVER" 'PI_WECHAT_DELIVER' pi-wechat-gateway/systemd
	hasgrep "A5 名册清扫存在并接在 drainInbox 上" 'maybeCollectPresenceGarbage' pi-mailbox/src/delivery.ts
	hasgrep "A6 清扫判据按 pid 死活 + 宽限期" 'DEAD_PRESENCE_AGE_MS' pi-mailbox/src/gc.ts
	# 判据不写死版本读数：0.5.0 / 0.6.2 是 2026-12-07 那天的版本，之后每发一次版这条就红（2026-12-09 实测已过期：
	# 现为 wechat 0.7.0 / mailbox 0.8.0）。真不变量是「包与 registry 同版本」：只改一侧（改了 package.json
	# 忘了 registry，或反之）才该红。
	# 历史口径：2026-12-07 本批发布 pi-wechat-gateway 0.5.0 / pi-mailbox 0.6.2，勿改为现读（那只是那天的读数）。
	chk "A7 版本号与 registry 一致" \
		'for p in pi-wechat-gateway pi-mailbox; do \
		   v=$(node -p "require(\"./$p/package.json\").version") || exit 1; \
		   grep -q "npm:$p@$v\b" registry.tsv || { echo "$p: package.json $v 与 registry 的 npm 段不一致"; exit 1; }; \
		 done'
	notgrep "A8 网关 README 无 PI_WECHAT_DELIVER=queue 旧口径" 'PI_WECHAT_DELIVER=queue|delivery\.mode' pi-wechat-gateway/README.md
	hasgrep "A9 mailbox README 提到名册卫生" '名册卫生' pi-mailbox/README.md
fi

if run_lane S; then
	sec 2 "S 分层自测"
	pkgtest pi-wechat-gateway
	pkgtest pi-mailbox
	typecheck
	contract S:contract-check
	pack pi-wechat-gateway
	pack pi-mailbox
	chk "S:presence-gc 阴性对照（死的删/活的留）" "timeout -k 10 120 node '$SLUG/presence-gc-selftest.mjs'"
fi

finish
