#!/usr/bin/env bash
# a1-loop —— 最简 loop 回归判据：policy/loop.ts 纯函数 + settle 驱动 + 阴性用例 + 文档口径
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
fail=0
# policy 纯模块存在且不反向依赖 units/extensions；policy 只许依赖 kit（C8 同口径）
[ -f pi-auto/src/policy/loop.ts ] && echo "PASS pi-auto/src/policy/loop.ts 存在" || { echo "FAIL missing pi-auto/src/policy/loop.ts"; fail=1; }
if [ -f pi-auto/src/policy/loop.ts ]; then
  grep -qE 'export function loopText\s*\(' pi-auto/src/policy/loop.ts && echo "PASS loopText 导出" || { echo "FAIL loopText 未导出"; fail=1; }
  grep -qE 'export function loopEnabled\s*\(' pi-auto/src/policy/loop.ts && echo "PASS loopEnabled 导出" || { echo "FAIL loopEnabled 未导出"; fail=1; }
  if grep -qE 'from "\.\./(units|extensions)|from "\.\./\.\./extensions' pi-auto/src/policy/loop.ts; then
    echo "FAIL policy/loop.ts 反向依赖 units/extensions"; fail=1
  else echo "PASS policy/loop.ts 无反向依赖"; fi
fi
# 旧 loop 正形：before_settle 返回 custom_message 草稿 + continue:true（不是 wake/nudge 系统消息）
grep -q 'loopText' pi-auto/src/units/session/settle.ts && echo "PASS settle 引 loopText" || { echo "FAIL settle 未接 loopText"; fail=1; }
grep -q 'pi-auto-continuation' pi-auto/src/units/session/settle.ts && echo "PASS settle customType=pi-auto-continuation" || { echo "FAIL settle 缺 pi-auto-continuation"; fail=1; }
grep -q 'continue: true' pi-auto/src/units/session/settle.ts && echo "PASS settle return continue:true" || { echo "FAIL settle 缺 continue:true"; fail=1; }
if grep -qE 'kind: "loop"|loop-wake|notifyTag\("auto", "loop"\)|\(\{pi:auto:loop|\(【pi:auto:loop】' pi-auto/src/units/session/settle.ts pi-auto/src/policy/loop.ts pi-auto/README.md pi-auto/test/loop.test.mjs; then
  echo "FAIL 仍残留 nudge/wake 形式 loop 文案或 kind"; fail=1
else echo "PASS 无 nudge/wake 形式 loop 残留"; fi
if grep -q 'notifyTag' pi-auto/src/policy/loop.ts; then echo "FAIL policy/loop.ts 仍用 notifyTag（nudge 标签）"; fail=1; else echo "PASS policy/loop.ts 无 nudge 标签"; fi
# 文档/文案：README 不再声称「不做 loop」，且写清 loop 开关/触发
if grep -q '不做 loop' pi-auto/README.md; then echo "FAIL pi-auto/README.md 仍写不做 loop"; fail=1; else echo "PASS README 已同步 loop 口径"; fi
grep -q 'PI_AUTO_LOOP' pi-auto/README.md && echo "PASS README 记 PI_AUTO_LOOP" || { echo "FAIL README 缺 PI_AUTO_LOOP"; fail=1; }
if grep -q '不做 loop' pi-auto/src/units/session/switch.ts; then echo "FAIL switch 工具描述仍写不做 loop"; fail=1; else echo "PASS switch 描述已同步"; fi
# 用例：新增 loop 用例（含 off / 等待件 / loop-wake 阴性）
T=pi-auto/test/loop.test.mjs
[ -s "$T" ] && echo "PASS loop.test.mjs 存在" || { echo "FAIL missing $T"; fail=1; }
if [ -s "$T" ]; then
  n=$(grep -cE '^test\(' "$T" || true); [ "$n" -ge 5 ] && echo "PASS loop 用例数=$n (>=5)" || { echo "FAIL loop 用例数=$n (<5)"; fail=1; }
  grep -q 'PI_AUTO_LOOP' "$T" && echo "PASS 用例覆盖 PI_AUTO_LOOP 阴性" || { echo "FAIL 用例未覆盖 PI_AUTO_LOOP"; fail=1; }
  grep -q 'pi-auto-continuation' "$T" && echo "PASS 用例断言 customType=pi-auto-continuation" || { echo "FAIL 用例未断言 pi-auto-continuation"; fail=1; }
  grep -q 'continue' "$T" && echo "PASS 用例断言 continue" || { echo "FAIL 用例未断言 continue"; fail=1; }
  grep -qE '计时器|auto_timer|等待件' "$T" && echo "PASS 用例覆盖等待件阴性" || { echo "FAIL 用例未覆盖等待件"; fail=1; }
  grep -q 'woken' "$T" && echo "PASS 用例断言不产生 wake 消息（非 nudge 阴性）" || { echo "FAIL 用例未断言 woken 为空"; fail=1; }
fi
# pi-auto 全量用例
o=$(timeout -k 10 300 npm test -w pi-auto 2>&1 | tail -12); prc=${PIPESTATUS[0]}
echo "== pi-auto rc=$prc"; echo "$o" | grep -E "^ℹ (tests|pass|fail)" | tr '\n' ' '; echo
[ "$prc" -eq 0 ] || { echo "FAIL npm test -w pi-auto"; fail=1; }
echo "$o" | grep -qE "^ℹ fail 0$" && echo "PASS pi-auto fail=0" || { echo "FAIL pi-auto fail!=0"; fail=1; }
# loop 新用例单独也跑一遍
timeout -k 10 120 node --test pi-auto/test/loop.test.mjs >/tmp/a1-loop.$$ 2>&1 && echo "PASS loop.test.mjs 单跑" || { echo "FAIL loop.test.mjs 单跑"; tail -20 /tmp/a1-loop.$$; fail=1; }
rm -f /tmp/a1-loop.$$
exit "$fail"
