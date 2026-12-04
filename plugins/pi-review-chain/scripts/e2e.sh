#!/usr/bin/env bash
# 可复现 e2e：造一个带 bug 的小仓库，让 xq.review-chain 跑一轮 review→fix，
# 断言 ① 父侧只拿到 verdict/计数 ② worker 真的修了那个 bug。
#
#   scripts/e2e.sh            # 默认：fix=true
#   ROUNDS=2 scripts/e2e.sh   # 修完再复核一次
set -euo pipefail

EXT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
EXT="$EXT_DIR/extensions/pi-review-chain.ts"
ROUNDS="${ROUNDS:-1}"
WORK="$(mktemp -d /tmp/pi-review-chain-e2e.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/src"
cat >"$WORK/src/total.js" <<'JS'
export function total(items) {
  let sum = 0;
  for (const item of items) sum += item.price;
  return sum;
}
JS
cat >"$WORK/src/total.test.mjs" <<'JS'
import assert from "node:assert/strict";
import { total } from "./total.js";

assert.equal(total([]), 0);
assert.equal(total([{ price: 2 }, { price: 3 }]), 5);
JS
git -C "$WORK" init -q
git -C "$WORK" add -A
git -C "$WORK" -c user.email=e2e@local -c user.name=e2e commit -qm "feat: total()"
# 前置条件：下面这行必须抛（total 不接受 null），否则脚本本身失效。
if node -e "import('$WORK/src/total.js').then(m=>m.total(null))" 2>/dev/null; then
  echo "FAIL: 夹具没有 bug，e2e 无意义" >&2
  exit 1
fi

ARGS="{\"workflow\":\"xq.review-chain\",\"async\":false,\"cwd\":\"$WORK\",\"args\":{\"task\":\"复核 src/total.js 的边界情况（null/undefined/非数组/缺 price）与 src/total.test.mjs 的覆盖\",\"fix\":true,\"rounds\":$ROUNDS}}"
PROMPT="调用 subagent 工具，参数严格为：$ARGS 。把工具返回结果原样贴出来。"

# 截止时间盒：reviewer + worker 各一轮，留足余量。
OUT="$(cd "$WORK" && timeout -k 15 900 pi -p --no-session -e "$EXT" -t subagent "$PROMPT" 2>&1)"
echo "$OUT"

fail=0
assert() { if ! eval "$2"; then echo "FAIL: $1" >&2; fail=1; else echo "PASS: $1"; fi; }

assert "父侧 verdict 是 fixed" "grep -q '\"verdict\": \"fixed\"' <<<\"\$OUT\""
assert "父侧拿到修了几条" "grep -Eq '\"fixed\": [0-9]+' <<<\"\$OUT\""
assert "worker 真的改成 null-safe" "grep -q 'item?.price' \"\$WORK/src/total.js\""
assert "测试被补上（文件变长）" "[ \"\$(wc -l <\"\$WORK/src/total.test.mjs\")\" -gt 6 ]"
assert "只读 reviewer 没有改仓库（改动仅来自 worker）" "! git -C \"\$WORK\" diff --name-only | grep -qv '^src/'"

exit "$fail"
