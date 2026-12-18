#!/usr/bin/env bash
# e2-hub-untouched —— 本批口径：hub HTTP 层与 lease 严格门槛不动（只记录 HUB-HTTP.md）。
set -u
BASE=${BASE_COMMIT:-1112981}
bad=$(git diff --name-only "$BASE" -- \
  pi-agent-handoff/src/providers/hub.ts \
  pi-peer-agent/src/transports/hub.mjs \
  pi-taskboard/src/boot.mjs \
  pi-hub-status/src/status.ts \
  pi-auto/src/units/lease/index.ts)
if [ -n "$bad" ]; then
  echo "本批不应改动 hub HTTP / lease 文件："
  echo "$bad"
  exit 1
fi
echo "hub HTTP/lease 文件未动"
