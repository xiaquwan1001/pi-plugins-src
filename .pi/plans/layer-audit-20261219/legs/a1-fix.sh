#!/usr/bin/env bash
# lane a 腿 1：改动包用例 + 边界/注册面/契约/可移植/typecheck 门
set -uo pipefail
cd "${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}" || exit 1
bash tools/verify.sh 2>&1 | tail -25
rc=${PIPESTATUS[0]}
echo "verify.sh rc=$rc"
[ "$rc" -eq 0 ] || exit 1
for p in web-search pi-project-rules pi-agent-handoff pi-file-write-guard pi-mailbox pi-plugins-ecosystem; do
  echo "== npm test -w $p"
  timeout -k 10 300 npm test -w "$p" 2>&1 | tail -8
  prc=${PIPESTATUS[0]}
  echo "$p rc=$prc"
  [ "$prc" -eq 0 ] || exit 1
done
exit 0
