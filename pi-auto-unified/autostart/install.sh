#!/bin/sh
# Install only this standalone launcher. Do not start any sessions or modify Pi settings.
set -eu
umask 077
cd "$(dirname "$0")"
config=${XDG_CONFIG_HOME:-"$HOME/.config"}
lib=$HOME/.local/lib/pi-auto-start
install -Dm644 start.mjs "$lib/start.mjs"
install -Dm644 pi-auto-start.service "$config/systemd/user/pi-auto-start.service"
mkdir -p "$config/pi-auto"
if [ ! -e "$config/pi-auto/workspaces" ]; then
    install -m600 workspaces.example "$config/pi-auto/workspaces"
fi
printf 'Config: %s\nPreview: node "%s/start.mjs" --dry-run\n' "$config/pi-auto/workspaces" "$lib"
