#!/usr/bin/env bash
# A1：G5 在当前仓为绿，且 verify.sh 已接入 G5。
set -u
node tools/boundary-gates.mjs g5 || exit 1
grep -q 'boundary-gates.mjs g5' tools/verify.sh || { echo "verify.sh 未接入 G5"; exit 1; }
echo "A1_OK g5 已接入"
