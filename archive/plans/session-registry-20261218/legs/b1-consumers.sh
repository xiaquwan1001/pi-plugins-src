#!/usr/bin/env bash
set -u
for p in pi-mailbox pi-peer-agent pi-wechat-gateway; do
  echo "--- $p"
  npm test -w "$p" --silent || exit 1
done
echo "B1_OK"
