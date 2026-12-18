#!/usr/bin/env bash
# A1：lane A 四个包测试全绿 + 迁移断言（去本地副本、改依赖 kit）。
set -u
grep -q 'from "pi-plugin-kit"' pi-taskboard/src/paths.mjs || { echo "taskboard paths.mjs 未从 kit import"; exit 1; }
! grep -qE 'function\s+expandHome\s*\(' pi-taskboard/src/paths.mjs || { echo "taskboard paths.mjs 仍有本地 expandHome 实现"; exit 1; }

grep -q 'readJson' pi-wechat-gateway/src/status.ts || { echo "wechat status.ts 未用 kit readJson"; exit 1; }
grep -q 'from "pi-plugin-kit"' pi-wechat-gateway/src/status.ts || { echo "wechat status.ts 未从 kit import"; exit 1; }
! grep -qE 'const\s+readJson\s*=' pi-wechat-gateway/src/status.ts || { echo "wechat status.ts 仍有本地 readJson"; exit 1; }

grep -q 'writeFileAtomic' web-search/config.ts || { echo "web-search config.ts 未改走 kit writeFileAtomic"; exit 1; }
! grep -q 'renameSync(' web-search/config.ts || { echo "web-search config.ts 仍有内联 rename 原子写"; exit 1; }

grep -q 'from "pi-plugin-kit"' pi-plugins-ecosystem/src/settings.mjs || { echo "ecosystem settings.mjs 未从 kit import"; exit 1; }
! grep -qE 'export\s+function\s+agentDir\s*\(' pi-plugins-ecosystem/src/settings.mjs || { echo "ecosystem settings.mjs 仍有本地 agentDir 实现"; exit 1; }
grep -q '"pi-plugin-kit": "0.6.5"' pi-plugins-ecosystem/package.json || { echo "ecosystem package.json 未 pin kit 0.6.5"; exit 1; }

for d in pi-taskboard pi-wechat-gateway web-search pi-plugins-ecosystem; do
  echo "--- npm test -w $d"
  npm test -w "$d" --silent || exit 1
done
echo "A1_OK"
