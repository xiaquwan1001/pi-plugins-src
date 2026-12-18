#!/usr/bin/env bash
# 门禁：消息来源标签（notify tag）在全仓的落地程度 + 每条注入文案的可解析性。
#
# 判据分两层：
#   A 静态不变量（便宜、不需要跑测试）：
#     A1 源码里不再有散装前缀（`【pi-auto …】` / `【微信】` / `【开机简报】` / 旧的 `pi-auto：…` 抬头）——
#        注释不算，只看代码行；
#     A2 每个生产方都从 `pi-plugin-kit` 取标签（`notifyTag` / `tagMessage`），不自己拼 `【pi:` 字面量。
#   S 分层自测（真跑）：S1 五个包 `npm test`；S2 TS 包 `tsc --noEmit`。
#
# 退出码：0 全绿 / 1 有红 / 2 环境不足（缺 node_modules 等）⇒ 诚实 SKIP，不算 PASS。
#
# `--selftest`：证明判据遇坏必红（在 git 工作区里改坏再还原，需干净的 git 状态）：
#     1. 把 kit 的 `NOTIFY_TAG_RE` 改坏 ⇒ `tagMessage` 不再认已带标签 ⇒ 幂等用例必红；
#     2. 把 pi-auto 的 idle 文案标签去掉 ⇒ 契约用例必红；
#     3. 把 pi-mailbox 的投递打标签换成恒等 ⇒ 附件/正文用例必红。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$ROOT" || exit 1
fail=0
note() { printf '%s\n' "$*"; }
check() { # check <名字> <命令...>
	local name="$1"; shift
	if "$@" >/tmp/notify-tag-gate.out 2>&1; then
		note "  ok   $name"
	else
		note "  FAIL $name"
		sed -n '1,40p' /tmp/notify-tag-gate.out | sed 's/^/       /'
		fail=$((fail + 1))
	fi
}

# 代码行里出现散装前缀（注释行不算）：`//`、`*`、`/*` 开头的一律跳过。
code_hits() { # code_hits <path...>
	rg -n --no-heading '【(pi-auto|微信|开机简报)|"pi-auto[：:]"' "$@" 2>/dev/null \
		| grep -vE ':[0-9]+:[[:space:]]*(//|\*|/\*)' || true
}

gate_a() {
	note "A 静态不变量"
	local hits
	hits="$(code_hits pi-auto/src pi-auto/extensions pi-mailbox/src pi-mailbox/index.ts \
		pi-agent-handoff/src pi-agent-handoff/extensions pi-wechat-gateway/src 2>/dev/null)"
	if [ -z "$hits" ]; then
		note "  ok   A1 源码里没有散装前缀（机器读标签，人读正文）"
	else
		note "  FAIL A1 仍有散装前缀："; printf '%s\n' "$hits" | sed 's/^/       /'; fail=$((fail + 1))
	fi

	local missing=""
	for f in pi-auto/src/units/session/idle.ts pi-auto/src/units/timer/index.ts pi-auto/src/units/bg/index.ts \
		pi-auto/src/policy/reminder.ts pi-auto/src/policy/handoff-policy.ts pi-auto/src/units/session/switch.ts \
		pi-mailbox/src/delivery.ts pi-agent-handoff/src/brief.ts pi-wechat-gateway/src/router.ts; do
		grep -q 'notifyTag\|tagMessage\|INBOUND_TAG' "$f" || missing="$missing $f"
	done
	if [ -z "$missing" ]; then
		note "  ok   A2 9 个注入面都从 kit 取标签"
	else
		note "  FAIL A2 这些注入面没接 kit 标签：$missing"; fail=$((fail + 1))
	fi
}

pkg_test() { # pkg_test <dir>
	[ -d "$1/node_modules" ] || [ -d "$ROOT/node_modules" ] || return 2
	(cd "$1" && npm test --silent)
}

gate_s() {
	note "S 分层自测"
	check "S1 pi-plugin-kit（notifyTag/parseNotifyTag/tagMessage + 合并抬头）" pkg_test pi-plugin-kit
	check "S2 pi-auto（含「每条唤醒文案带 【pi:auto:<kind>】」契约用例）" pkg_test pi-auto
	check "S3 pi-mailbox（投递面加标签、生产者标签不覆盖）" pkg_test pi-mailbox
	check "S4 pi-agent-handoff（kickoff 带 【pi:handoff:kickoff】）" pkg_test pi-agent-handoff
	check "S5 pi-wechat-gateway（入站 【pi:wechat:in】）" pkg_test pi-wechat-gateway
	for d in pi-auto pi-mailbox pi-agent-handoff pi-wechat-gateway; do
		check "S6 $d tsc" bash -c "cd '$d' && npx tsc --noEmit -p tsconfig.json"
	done
}

selftest() {
	note "自检（判据遇坏必红）"
	if [ -n "$(git status --porcelain)" ]; then
		note "  SKIP 工作区不干净：--selftest 会改文件再还原，请先提交/暂存"; return 2
	fi
	local rc=0
	probe() { # probe <文件> <python 表达式(读 s、写 s)> <包目录> <测试名> <期望>
		local file="$1" expr="$2" dir="$3" pattern="$4" want="$5"
		python3 - "$file" "$expr" <<'PY'
import sys
p, expr = sys.argv[1], sys.argv[2]
s = open(p).read()
s2 = eval(expr)
assert s2 != s, "变异没有改变文件"
open(p, 'w').write(s2)
PY
		local out; out="$(cd "$dir" && node --test --test-name-pattern="$pattern" 'test/*.test.mjs' 2>&1)"
		git checkout -- "$file"
		if printf '%s' "$out" | grep -qE '^ℹ tests 0'; then
			note "  FAIL $want（pattern 没匹配到用例 ⇒ 自检本身假绿，检查 --test-name-pattern）"
			rc=1
		elif printf '%s' "$out" | grep -qE '^ℹ fail [1-9]'; then
			note "  ok   $want（变异后必红）"
		else
			note "  FAIL $want（变异后仍绿 ⇒ 判据没有判别力）"
			rc=1
		fi
	}
	probe pi-plugin-kit/index.mjs \
		"s.replace('/^【pi:', '/^XX【pi:')" pi-plugin-kit "tagMessage" "kit：标签正则改坏 ⇒ 幂等用例红"
	probe pi-auto/src/units/session/idle.ts \
		"s.replace('\${notifyTag(\"auto\", \"idle\")} ', '')" pi-auto "kind 可机读" \
		"pi-auto：idle 文案去掉标签 ⇒ 契约用例红"
	probe pi-mailbox/src/delivery.ts \
		"s.replace('tagMessage(raw, \"mailbox\")', 'raw')" pi-mailbox "无 attachments 字段" \
		"pi-mailbox：投递面不打标签 ⇒ 正文用例红"
	return "$rc"
}

case "${1:-}" in
--selftest)
	selftest; exit $?
	;;
*)
	gate_a
	gate_s
	;;
esac

if [ "$fail" -eq 0 ]; then note "gate: PASS（fail=0）"; else note "gate: FAIL（fail=$fail）"; fi
[ "$fail" -eq 0 ]
