#!/usr/bin/env bash
# nudge.sh —— 兼容 shim（2026-12-04 起实体并入 pi-orch，子命令 msg/list/done）。
# wrapup.sh 仍按老名字调用；新代码请用 `pi-orch msg|list|done`。
H="$HOME/.pi/boot-agents"
exec "$H/pi-orch" nudge "$@"
