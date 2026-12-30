#!/usr/bin/env bash
# Runner-side bootstrap only. Never install into the runner or copy its HOME/config.
set -euo pipefail
block() { echo "BLOCK 77: $*" >&2; exit 77; }
for tool in bwrap jq strace tmux; do command -v "$tool" >/dev/null || block "missing $tool"; done
archive=$RUNNER_TEMP/pi-ci.tar
[[ -f $archive ]] || block 'missing pi-ci.tar'
[[ ! -L $archive && $PI_CI_BUNDLE_SHA256 =~ ^[0-9a-f]{64}$ ]] || exit 1
printf '%s  %s\n' "$PI_CI_BUNDLE_SHA256" "$archive" | sha256sum --check -
box=$(mktemp -d "$RUNNER_TEMP/pi-ci.XXXXXXXX")
trap 'rm -rf -- "$box"' EXIT
mkdir "$box/inputs" "$box/out"
tar --no-same-owner -xf "$archive" -C "$box/inputs"
cd "$box/inputs"
for item in node/bin/{node,npm} pi/node_modules/.bin/pi b2 extra; do
  [[ -e $item ]] || block "missing bundle/$item"
done
# Pass only selector inputs, never event bodies, tokens, output channels or runner sockets.
jq '{before, pull_request:{base:{sha:.pull_request.base.sha},head:{sha:.pull_request.head.sha}}}' \
  "$GITHUB_EVENT_PATH" > "$box/event.json"
if ! bwrap --unshare-all --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib \
    --symlink usr/lib64 /lib64 -- /bin/true; then block 'bwrap namespaces unavailable'; fi
bwrap --unshare-all --die-with-parent --new-session --clearenv \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --ro-bind /etc/alternatives /etc/alternatives --ro-bind /etc/passwd /etc/passwd \
  --ro-bind /etc/group /etc/group --ro-bind /etc/hosts /etc/hosts \
  --ro-bind "$PWD/node" /node --ro-bind "$PWD/pi" /pi-host --ro-bind "$PWD/extra" /extra \
  --ro-bind "$GITHUB_WORKSPACE" /source --tmpfs /project --tmpfs /npm-packages \
  --ro-bind "$PWD/b2" /project/.pi-release/src/cache/b2 \
  --ro-bind "$box/event.json" /event.json --bind "$box/out" /out \
  --dev /dev --proc /proc --tmpfs /tmp --dir /tmp/home --chdir /project \
  --setenv PATH /pi-host/node_modules/.bin:/node/bin:/usr/bin:/bin \
  --setenv HOME /tmp/home --setenv TMPDIR /tmp --setenv LANG C.UTF-8 \
  --setenv GITHUB_SHA "$GITHUB_SHA" --setenv GITHUB_EVENT_NAME "$GITHUB_EVENT_NAME" \
  --setenv GITHUB_EVENT_PATH /event.json --setenv GITHUB_OUTPUT /out/selection \
  -- bash -euc 'cp -a /source src; cd src; exec bash scripts/release/ci/job.sh --offline "$@"' ci "$@"
if [[ $1 == changed ]]; then
  file=$box/out/selection
  [[ -f $file && ! -L $file ]] || exit 1
  grep -Ex 'any=(true|false)' "$file" >> "$GITHUB_OUTPUT"
  rows=$(grep '^matrix=' "$file" | cut -c8- | jq -cse 'select(length==1 and (.[0]|type=="array")) | .[0]')
  printf 'matrix=%s\n' "$rows" >> "$GITHUB_OUTPUT"
fi
