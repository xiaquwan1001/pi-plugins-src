#!/usr/bin/env bash
set -u
for p in pi-auto pi-agent-handoff pi-mailbox pi-reload-queue pi-undo-stack; do
  echo "--- $p"
  npm test -w "$p" --silent || exit 1
done
echo "B1_OK"
