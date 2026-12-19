#!/usr/bin/env bash
# e1-surface —— expected-paths 全在盘上 + 全仓 verify + 受影响包用例
set -u
R=$(cd -- "$(dirname -- "$0")/.." && pwd)
REPO=$(git -C "$R" rev-parse --show-toplevel 2>/dev/null) || REPO=$(cd -- "$R/../.." && pwd)
f="$R/expected-paths.txt"
[ -s "$f" ] || { echo "缺 expected-paths.txt 或为空 ⇒ 无可判面"; exit 3; }
miss=0
while IFS= read -r p; do
  case "$p" in ''|'#'*) continue ;; esac
  [ -e "$REPO/$p" ] || { echo "缺路径 $p"; miss=1; }
done <"$f"
[ "$miss" -eq 0 ] || exit 1
echo "写面 $(grep -cvE '^\s*(#|$)' "$f") 条全在盘上"
fail=0
outv=$(timeout -k 10 300 bash tools/verify.sh 2>&1 | tail -4); prc=${PIPESTATUS[0]}
echo "$outv"; [ "$prc" -eq 0 ] && echo "$outv" | grep -q "fail=0" && echo "PASS verify.sh fail=0" || { echo "FAIL verify.sh rc=$prc"; fail=1; }
for p in pi-auto pi-mailbox pi-agent-handoff pi-session-inject pi-hub-client pi-source-gate pi-project-rules pi-session-integrity pi-plugins-ecosystem; do
  TO=$(mktemp /tmp/e1-test.XXXXXX)
  timeout -k 10 300 npm test -w "$p" >"$TO" 2>&1; prc=$?
  o=$(grep -E "^ℹ (tests|pass|fail)" "$TO" | tr '\n' ' ')
  echo "== $p rc=$prc $o"
  [ "$prc" -eq 0 ] || { echo "FAIL npm test -w $p"; tail -15 "$TO"; fail=1; }
  echo "$o" | grep -qE "fail 0" || { echo "FAIL npm test -w $p fail!=0"; fail=1; }
  rm -f "$TO"
done
exit "$fail"
