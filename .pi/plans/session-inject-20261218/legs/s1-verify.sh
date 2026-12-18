#!/usr/bin/env bash
# S1：旧的整仓验收门（tools/verify.sh）按用户指示临时禁用，诚实地报 SKIP（gatekit rc=3），不假装通过。
set -u
echo "SKIP tools/verify.sh 临时禁用（用户指示：避免版本号/依赖发布状态卡门；见 PLAN.md「临时禁用」）"
exit 3
