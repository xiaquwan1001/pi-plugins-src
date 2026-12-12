#!/usr/bin/env bash
# 第二批 lane 验收门：三态（本仓无 SKIP 条件）。
set -uo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$ROOT/../../.." && pwd)"
lane="${1:-}"
[ -z "$lane" ] && { echo "usage: gate.sh W1|W2|W3"; exit 2; }
fail=0

case "$lane" in
  W1)
    # 判据不是「函数名」而是「重实现特征」——改名成箭头函数不能绕过门，真正的别名（调 kit）也不会误报：
    #   · /proc/<pid>/stat 自己解析 ⇒ 存活判据副本
    #   · 自己读 PI_CODING_AGENT_DIR 再拼路径 ⇒ agentDir 副本
    #   · writeFileSync+renameSync 成对 ⇒ 原子写副本
    #   · 自己写 writeStateJson 实现（有函数体）⇒ 需委托 kit
    # 白名单：pi-session-integrity/src/paths.mjs 的 resolveAgentDir(agentDir) 是显式覆盖的契约出口（CORE_API_VERSION=3），
    # 它调 kit agentDir()、不重实现；同名的四种特征都不会命中。
    hits=""
    hits+=$(grep -rnE 'readFileSync\(`?[^`)]*/proc/\$\{[^}]*\}/stat' --include=*.ts --include=*.mjs \
        "$REPO/pi-session-integrity" "$REPO/pi-agent-handoff" "$REPO/pi-file-write-guard" "$REPO/pi-wechat-gateway" 2>/dev/null \
        | grep -v node_modules | grep -v '/test/' || true)
    hits+=$(grep -rnE 'PI_CODING_AGENT_DIR' --include=*.ts --include=*.mjs \
        "$REPO/pi-session-integrity" "$REPO/pi-agent-handoff" "$REPO/pi-file-write-guard" "$REPO/pi-wechat-gateway" 2>/dev/null \
        | grep -v node_modules | grep -v '/test/' \
        | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(\*|/\*\*|//)' \
        | grep -E 'path\.join\(' || true)
    hits+=$(grep -rnE 'renameSync\(\$?\{?tmp' --include=*.ts --include=*.mjs \
        "$REPO/pi-session-integrity" "$REPO/pi-agent-handoff" "$REPO/pi-file-write-guard" "$REPO/pi-wechat-gateway" 2>/dev/null \
        | grep -v node_modules | grep -v '/test/' || true)
    if [ -n "$hits" ]; then echo "FAIL W1: 仍有本地重实现（见下）"; echo "$hits"; fail=1; fi
    for p in pi-session-integrity pi-agent-handoff pi-file-write-guard pi-wechat-gateway; do
      ( cd "$REPO/$p" && npm test >/tmp/w1-$p.log 2>&1 ) || { echo "FAIL W1: $p npm test 红（/tmp/w1-$p.log）"; fail=1; }
    done
    ;;
  W2)
    grep -q 'pi-auto' "$REPO/pi-wechat-gateway/test/router.test.mjs" && \
      grep -q 'import(`${base}/extensions/pi-auto.ts`)' "$REPO/pi-wechat-gateway/test/router.test.mjs" && {
        echo "FAIL W2: slug 动态对拍仍在"; fail=1; }
    grep -q '与 pi-auto' "$REPO/pi-wechat-gateway/src/slug.ts" && { echo "FAIL W2: slug.ts 仍声称同源"; fail=1; }
    ( cd "$REPO/pi-wechat-gateway" && node --test test/router.test.mjs >/tmp/w2-router.log 2>&1 ) || { echo "FAIL W2: router.test 红"; fail=1; }
    grep -q 'skipped 1' /tmp/w2-router.log && { echo "FAIL W2: 仍有 1 条 skip"; fail=1; }
    awk -F'\t' '$1=="pi-hub-status"{print $2}' "$REPO/registry.tsv" | grep -qx '仅参考' || { echo "FAIL W2: hub-status 未改「仅参考」"; fail=1; }
    ;;
  W3)
    for g in G1 G2 G3; do
      grep -q "$g" "$REPO/tools/verify.sh" || { echo "FAIL W3: verify.sh 缺 $g"; fail=1; }
    done
    [ -f "$REPO/docs/ownership.md" ] || { echo "FAIL W3: 缺 docs/ownership.md"; fail=1; }
    # 阴性控制必须留证据：故意构造一条重复工具名，G1 必须红
    tmp="$(mktemp -d)"; mkdir -p "$tmp/a" "$tmp/b"
    printf 'export default (pi)=>{pi.registerTool({name:"dup_tool",handler(){}})}\n' > "$tmp/a/x.ts"
    cp "$tmp/a/x.ts" "$tmp/b/y.ts"
    # 阴性控制：注入重名工具后 G1 必须**非零**（真实红）⇒ 所以这里用 && 判「没红才是门的问题」。
    ( cd "$REPO" && bash tools/verify.sh --only-g1 --root "$tmp" >/tmp/w3-neg.log 2>&1 ) \
      && { echo "FAIL W3: 阴性控制没有红（注入重复工具名仍绿）"; fail=1; }
    ;;
  *) echo "FAIL: 未知 lane $lane"; exit 1 ;;
esac

[ "$fail" -eq 0 ] && echo "PASS $lane"
exit "$fail"
