#!/usr/bin/env bash
# b2-guard —— pi-file-write-guard 过时字段清理不破兼容
set -u
HERE=$(cd -- "$(dirname -- "$0")/.." && pwd)
ROOT=${ROOT:-$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || (cd -- "$HERE/../../.." && pwd))}
cd "$ROOT/pi-file-write-guard" || exit 1
npm run check >/tmp/b2-guard.log 2>&1 || { tail -60 /tmp/b2-guard.log; exit 1; }
echo "PASS B2: pi-file-write-guard typecheck+test 绿"
