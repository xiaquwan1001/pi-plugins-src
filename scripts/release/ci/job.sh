#!/usr/bin/env bash
# Common checks. Only the explicitly isolated entry point supplies --offline.
set -euo pipefail
mode=development
if [[ ${1:-} == --offline ]]; then mode=offline; shift; fi
job=${1:?expected changed, consumer, contract or package}
case "$job" in changed|consumer|contract|package) ;; *) exit 1 ;; esac
ref=$(git rev-parse HEAD)
[[ ${GITHUB_SHA:-$ref} == "$ref" ]] || { echo 'FAIL: checkout SHA mismatch' >&2; exit 1; }
export TZ=Asia/Shanghai
unset PI_CLEAN_AGENT_SNAPSHOT NODE_PATH NODE_OPTIONS
printf 'CI job=%s pkg=%s commit=%s mode=%s\n' "$job" "${2:-}" "$ref" "$mode"
block() { echo "BLOCK 77: $*" >&2; exit 77; }

if [[ $mode == offline ]]; then
  # shellcheck source=offline.sh
  source "$(dirname "$0")/offline.sh"
else
  # Do not require a seeded archive, tracing or network namespaces for routine development.
  audit() { shift; "$@"; }
  if [[ $job == changed ]]; then
    node scripts/ci-changed.mjs
    exit 0
  fi
  npm install --ignore-scripts --no-package-lock --no-audit --no-fund
  if [[ $job == consumer || ( $job == package && ${2:-} == pi-mailbox ) ]]; then
    # Only use the workspace for the Pi executable. Installation roots are fresh and isolated.
    [[ -x node_modules/.bin/pi ]] || block 'missing Pi CLI'
    export PATH="$PWD/node_modules/.bin:$PATH"
    node scripts/release/registry/consumer.mjs
  fi
fi

snapshot() {
  audit "$job:snapshot" node --input-type=module - "$ref" <<'JS'
import assert from 'node:assert/strict';
import {buildSnapshot} from './scripts/release/snapshot.mjs';
const ref = process.argv[2];
const {source, snapshotDir} = await buildSnapshot({root:process.cwd(), ref});
assert.equal(source.commit, ref);
assert.equal(source.dirty, false);
console.log(snapshotDir);
JS
}

case "$job" in
  consumer)
    # B3 creates a different HOME, npm cache and registry per root.
    dir=$(snapshot)
    echo "SNAPSHOT $dir"
    audit consumer:pi node scripts/check-clean-agent.mjs --local-snapshot "$dir"
    ;;
  contract)
    audit selftest node scripts/ci-changed.mjs --selftest
    audit scripts node --test tests/release/ci.test.mjs tests/release/pack-gates.test.mjs tests/contracts/contract-c18.test.mjs scripts/ci-changed-selection.test.mjs \
      scripts/check-installed-versions.test.mjs scripts/bench/test/*.test.mjs
    audit catalog node scripts/check-catalog.mjs --check
    audit doctor python3 bin/pi-plugins doctor --self-test --offline
    audit handoff node --test pi-auto-unified/autostart/*.test.mjs tests/contracts/handoff-retry.test.mjs tests/contracts/worker-handoff.test.mjs
    if [[ $mode == offline ]]; then
      export WECHAT_MCP_TEST_BIN="$(realpath ../../npm-packages/wechat)/node_modules/.bin/wechat-gateway"
      audit contracts node tests/contracts/contract-check.mjs
    else
      # A standalone checkout has no sibling repositories.
      [[ -s registry.tsv ]] || block 'missing registry.tsv'
      rc=0
      node tests/contracts/contract-check.mjs || rc=$?
      case $rc in
        0) ;;
        77) echo '::notice::Standalone checkout: external contract samples unavailable (see SKIP above)' ;;
        *) exit "$rc" ;;
      esac
    fi
    audit scan node scripts/prepublish-scan.mjs
    audit face bash scripts/check-release-face.sh --offline
    ;;
  package)
    pkg=${2:?missing package key}
    row=$(jq -ce --arg pkg "$pkg" '[.[] | select(.pkg == $pkg)] | select(length == 1) | .[0]' scripts/ci-matrix.json)
    [[ -z $(jq -r '.apt' <<< "$row") ]] || block "unprepared platform tools for $pkg"
    cmd=$(jq -er '.cmd | select(test("^[a-zA-Z][a-zA-Z0-9:-]*$"))' <<< "$row")
    ws=$(jq -er --arg pkg "$pkg" '[.workspaces[] | select(split("/")[-1] == $pkg)] | select(length == 1) | .[0]' package.json)
    audit "$pkg:typecheck" npm run typecheck
    if [[ $pkg == pi-mailbox ]]; then
      # The existing npm-install test must not fall back to extracting + linking source.
      PI_CLEAN_AGENT_SNAPSHOT=$(snapshot)
      export PI_CLEAN_AGENT_SNAPSHOT
      echo "MAILBOX-TEST $PI_CLEAN_AGENT_SNAPSHOT"
    fi
    audit "$pkg:$cmd" npm run "$cmd" -w "$ws"
    audit "$pkg:pack" npm pack --dry-run -w "$ws"
    ;;
esac
