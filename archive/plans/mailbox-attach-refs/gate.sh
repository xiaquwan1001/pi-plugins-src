#!/usr/bin/env bash
# gate for mailbox-attach-refs: 消息带附件路径引用，投递复用 pi 原生 content 数组
set -uo pipefail
# 本仓根由脚本位置推导（`.pi/plans/<batch>/gate.sh` 的上三级）；PM 仍可用 env 覆盖。
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
PM="${PM:-$ROOT/pi-mailbox}"
# 目标不存在 = 「这份 checkout 里没有这个包」，诚实 SKIP（77），不是 FAIL（第 8 轮 A2-07）。
[ -d "$PM" ] || { echo "GATE: SKIP (no pi-mailbox at $PM；设 PM= 指向 checkout)"; exit 77; }
cd "$PM" 2>/dev/null || { echo "GATE: SKIP (cd $PM 失败)"; exit 77; }
fail=0; ok(){ printf '  PASS %s\n' "$1"; }; no(){ printf '  FAIL %s\n' "$1"; fail=1; }

# 1) 契约文件必须写清 attachments 字段（真源优先）
grep -q "attachments" contract.md && ok "contract.md 记录 attachments 字段" || no "contract.md 未记录 attachments"
grep -qE "path.*绝对路径|绝对路径" contract.md && ok "契约写明是路径引用" || no "契约未写明路径引用"

# 2) 投递层必须真的用 pi 原生 content 数组（不是拼字符串）
grep -qE "ImageContent|type:\s*[\"']image[\"']" index.ts src/delivery.ts && ok "投递用 ImageContent" || no "未见 ImageContent（未复用 pi 原生）"
grep -qE "sendUserMessage\((content|parts|blocks|items)" index.ts && ok "sendUserMessage 传 content 数组" || no "sendUserMessage 仍只传字符串"

# 3) 路径白名单（防任意文件读取）
grep -qE "allowRoot|isAllowedPath|withinRoot|白名单" src/*.ts index.ts && ok "有附件路径白名单" || no "缺附件路径白名单"

# 4) 单附件大小闸
grep -qE "32 \* 1024 \* 1024|MAX_ATTACH|MAX_ATTACHMENT" src/*.ts index.ts && ok "有单附件字节闸" || no "缺单附件字节闸"

# 5) CLI 能带附件
grep -qE "\-\-attach|--image" bin/mailbox-send && ok "CLI 支持 --attach" || no "CLI 未支持 --attach"

# 6) 测试与类型
if timeout -k 20 300 npm test >/tmp/gate-m-test.log 2>&1; then ok "npm test 通过"; else no "npm test 失败（/tmp/gate-m-test.log）"; fi
if timeout -k 20 300 npm run typecheck >/tmp/gate-m-tc.log 2>&1; then ok "typecheck 通过"; else no "typecheck 失败（/tmp/gate-m-tc.log）"; fi
# 7) 测试里有附件用例
grep -rqE "attachments|ImageContent" test/ 2>/dev/null && ok "test/ 有附件用例" || no "test/ 未见附件用例"

echo
[ "$fail" -eq 0 ] && echo "GATE: PASS" || echo "GATE: FAIL"
exit "$fail"
