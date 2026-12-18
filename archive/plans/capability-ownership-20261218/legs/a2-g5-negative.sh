#!/usr/bin/env bash
# A2：G5 阴性控制 —— 临时 root 注入「白名单外的第二份实现」必红（rc!=0）；
# 只含 owner 文件/干净 root 必绿（rc=0）。
set -u
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
BAD="$TMP/bad"
mkdir -p "$BAD/pi-auto"
echo '{"name":"tmp","private":true,"workspaces":["pi-auto"]}' > "$BAD/package.json"
printf 'export function x(){ pi.sendUserMessage("hi"); }\n' > "$BAD/pi-auto/x.ts"
if node tools/boundary-gates.mjs g5 --root "$BAD" >/dev/null 2>&1; then
  echo "阴性对照失败：注入第二份 sendUserMessage 实现后 G5 仍绿"; exit 1
fi
GOOD="$TMP/good"
mkdir -p "$GOOD/pi-plugin-kit"
echo '{"name":"tmp","private":true,"workspaces":["pi-plugin-kit"]}' > "$GOOD/package.json"
printf 'export function claimSettleDispatch(){}\n' > "$GOOD/pi-plugin-kit/index.mjs"
node tools/boundary-gates.mjs g5 --root "$GOOD" >/dev/null 2>&1 || { echo "阳性对照失败：owner 文件命中也被判红"; exit 1; }
echo "A2_OK 阴/阳两侧通过"
