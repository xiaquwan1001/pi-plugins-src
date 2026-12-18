#!/usr/bin/env bash
# C2：hub HTTP 延后规划记录存在，且 docs/capabilities.md 引用该口径。
set -u
f=".pi/plans/capability-converge2-20261218/HUB-HTTP.md"
[ -s "$f" ] || { echo "缺 HUB-HTTP.md"; exit 1; }
grep -q 'hubSubmit' "$f" && grep -q 'hubSpawn' "$f" && grep -q 'hubRequest' "$f" || { echo "HUB-HTTP.md 未列齐 3 份实现"; exit 1; }
grep -q '触发条件' "$f" || { echo "HUB-HTTP.md 缺触发条件"; exit 1; }
grep -qE 'HUB-HTTP|hub HTTP.*(延后|不变)' docs/capabilities.md || { echo "docs/capabilities.md 未记 hub HTTP 延后"; exit 1; }
echo "C2_OK"
