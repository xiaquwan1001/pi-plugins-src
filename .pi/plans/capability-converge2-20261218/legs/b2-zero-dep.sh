#!/usr/bin/env bash
# B2：hub-client / source-gate / auto contract 去本地 helper 副本 + 三包测试。
set -u
grep -q 'from "pi-plugin-kit"' pi-hub-client/index.mjs || { echo "hub-client 未从 kit import"; exit 1; }
! grep -qE 'function\s+readJson\s*\(' pi-hub-client/index.mjs || { echo "hub-client 仍有本地 readJson"; exit 1; }
grep -q '"pi-plugin-kit": "0.6.5"' pi-hub-client/package.json || { echo "hub-client package.json 未 pin kit 0.6.5"; exit 1; }

grep -q 'from "pi-plugin-kit"' pi-source-gate/index.mjs || { echo "source-gate 未从 kit import"; exit 1; }
! grep -qE 'function\s+(homeDir|agentDir|expandHome)\s*\(' pi-source-gate/index.mjs || { echo "source-gate 仍有本地路径 helper"; exit 1; }
grep -q '"pi-plugin-kit": "0.6.5"' pi-source-gate/package.json || { echo "source-gate package.json 未 pin kit 0.6.5"; exit 1; }

grep -q 'from "pi-plugin-kit"' pi-auto/src/contract.mjs || { echo "auto contract.mjs 未从 kit import"; exit 1; }
! grep -qE 'function\s+(homeDir|procStartOf|holderMatches)\s*\(' pi-auto/src/contract.mjs || { echo "auto contract.mjs 仍有本地 helper 实现"; exit 1; }
grep -qE 'export\s+function\s+agentDirOf|export\s*\{[^}]*agentDirOf' pi-auto/src/contract.mjs || { echo "auto contract.mjs 丢了 agentDirOf 导出"; exit 1; }
grep -q '"pi-plugin-kit": "0.6.5"' pi-auto/package.json || { echo "auto package.json 未 pin kit 0.6.5"; exit 1; }

for d in pi-hub-client pi-source-gate pi-auto; do
  echo "--- npm test -w $d"
  npm test -w "$d" --silent || exit 1
done
echo "B2_OK"
