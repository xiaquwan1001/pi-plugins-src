#!/usr/bin/env bash
set -u
for cmd in \
  "npm run typecheck --silent" \
  "node scripts/check-catalog.mjs" \
  "node scripts/check-registration-matrix.mjs --check" \
  "node tools/boundary-gates.mjs g2" \
  "node tools/boundary-gates.mjs g5" \
  "bash tools/verify.sh"; do
  echo "--- $cmd"
  eval "$cmd" || exit 1
done
echo "A2_OK"
