#!/usr/bin/env bash
# I1（占位，待 lane I 启动后细化）：五处内联存量已迁 kit 或在 docs/capabilities §5 登记理由；
# G5 path-json-io 覆盖内联写法且有阴/阳控制；相关包测试不减。
set -u
node tools/boundary-gates.mjs g5 || exit 1
grep -q 'PI_CODING_AGENT_DIR' pi-taskboard/src/pointer.mjs && { echo "pointer.mjs 仍有内联 agentDir"; exit 1; } || true
grep -q 'os.homedir()' pi-mailbox/src/attachments.ts && { echo "attachments.ts 仍有内联 homeDir"; exit 1; } || true
npm test -w pi-taskboard --silent || exit 1
npm test -w pi-mailbox --silent || exit 1
npm test -w pi-plugins-ecosystem --silent || exit 1
npm test -w web-search --silent || exit 1
npm test -w pi-hub-status --silent || exit 1
echo "I1_OK"
