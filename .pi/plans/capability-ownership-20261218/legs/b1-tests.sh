#!/usr/bin/env bash
# B1：本轮迁移涉及的 5 个包逐包 npm test 全绿。
set -u
for p in pi-plugin-kit pi-auto pi-agent-handoff pi-peer-agent pi-reload-queue; do
  echo "--- $p"
  npm test -w "$p" --silent || exit 1
done
echo "B1_OK"
