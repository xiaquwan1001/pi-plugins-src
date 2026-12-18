#!/usr/bin/env bash
# A2：轻量门（typecheck / catalog / registration / G4 / G5）。
# 旧的整仓验收门 tools/verify.sh 按用户指示临时禁用（避免卡在版本号/依赖发布状态上）；
# 见 PLAN.md「临时禁用」。
set -u
for cmd in \
  "npm run typecheck --silent" \
  "node scripts/check-catalog.mjs" \
  "node scripts/check-registration-matrix.mjs --check" \
  "node tools/boundary-gates.mjs g4" \
  "node tools/boundary-gates.mjs g5"; do
  echo "--- $cmd"
  eval "$cmd" || exit 1
done
echo "A2_OK"
