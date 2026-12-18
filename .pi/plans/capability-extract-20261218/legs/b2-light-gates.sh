#!/usr/bin/env bash
# 轻量门（旧门封存，不跑 verify.sh/prepublish-scan）。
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
echo "LIGHT_OK"
