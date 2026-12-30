#!/usr/bin/env bash
# Inside the disposable CI namespace only. No optional legs: 77 must reach the runner.
set -euo pipefail
block() { echo "BLOCK 77: $*" >&2; exit 77; }
job=${1:?expected changed, consumer, contract or package}
case "$job" in changed|consumer|contract|package) ;; *) exit 1 ;; esac
for tool in node npm pi strace python3 git tar jq; do command -v "$tool" >/dev/null || block "missing $tool"; done
[[ $(stat -f -c %T .) == tmpfs && $(stat -f -c %T ../../npm-packages) == tmpfs ]] || block 'private tmpfs required'
[[ $(awk -F: 'NR>2 {gsub(/ /,"",$1);print $1}' /proc/net/dev) == lo ]] || block 'loopback-only network required'
[[ ! -e node_modules && ! -L node_modules && ! -e .npmrc && ! -L .npmrc ]] || exit 1
ref=$(git rev-parse HEAD)
[[ ${GITHUB_SHA:-$ref} == "$ref" ]] || { echo 'FAIL: checkout SHA mismatch' >&2; exit 1; }
box=$(mktemp -d)
export HOME=$box/home TZ=Asia/Shanghai
mkdir "$HOME" "$box/client"
export npm_config_cache=$box/client npm_config_userconfig=$box/user.npmrc npm_config_globalconfig=$box/global.npmrc
export npm_config_registry=http://127.0.0.1:9/ npm_config_offline=true npm_config_fetch_retries=0
export npm_config_update_notifier=false npm_config_audit=false npm_config_fund=false npm_config_ignore_scripts=true
unset PI_CLEAN_AGENT_SNAPSHOT NODE_PATH NODE_OPTIONS
printf 'CI job=%s pkg=%s commit=%s net=lo cache=empty\n' "$job" "${2:-}" "$ref"

# Trace only destination addresses (no payloads, command lines, headers or env).
# Network isolation is mandatory independently of tracing. Include all descendants.
audit() {
  local phase=$1 rc=0 log=$box/connect
  shift
  strace -f -qq --seccomp-bpf -e trace=connect -o "$log" -- "$@" || rc=$?
  python3 - "$log" "$phase" "$rc" <<'PY'
import collections, ipaddress, re, sys
counts = collections.Counter()
for line in open(sys.argv[1]):
    if 'sa_family=AF_INET' not in line: continue
    match = re.search(r'(?:inet_addr\(|inet_pton\(AF_INET6, )"([^"]+)"', line)
    if not match: sys.exit('FAIL: unparsed inet destination')
    ip = ipaddress.ip_address(match[1]); ip = getattr(ip, 'ipv4_mapped', None) or ip
    counts[str(ip) if ip.is_loopback else 'external'] += 1
print('AUDIT', sys.argv[2], 'rc='+sys.argv[3], 'connect='+str(dict(counts)), 'external='+str(counts['external']), file=sys.stderr)
if counts['external']: sys.exit('FAIL: non-loopback connect')
PY
  if ((rc == 77)); then block "$phase"; fi
  if ((rc != 0)); then echo "FAIL: $phase rc=$rc" >&2; return 1; fi
}
if [[ $job == changed ]]; then
  audit selector node scripts/ci-changed.mjs
  exit 0
fi

audit "$job:inputs" node --input-type=module - "$job" "${PI_CI_EXTRA:-/extra}" <<'JS'
import {execFileSync} from 'node:child_process';
import {checkPlatform, prepare} from './scripts/release/ci/deps.mjs';
const version = cmd => execFileSync(cmd, ['--version'], {encoding:'utf8'}).trim();
try {
  const host = {platform:process.platform, arch:process.arch, glibc:process.report.getReport().header.glibcVersionRuntime,
    node:process.version, npm:version('npm'), pi:version('pi')};
  console.log('TOOLS', JSON.stringify(host));
  checkPlatform(host);
  prepare(process.argv[2], process.argv[3]);
} catch (e) {
  console.error(e.message);
  process.exitCode = e.exitCode === 77 ? 77 : 1;
}
JS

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
    # No workspace installation. B3 creates a different HOME, npm cache and registry per root.
    dir=$(snapshot)
    echo "SNAPSHOT $dir"
    audit consumer:pi node scripts/check-clean-agent.mjs --local-snapshot "$dir"
    ;;
  contract)
    audit selftest node scripts/ci-changed.mjs --selftest
    audit scripts node --test tests/release/ci.test.mjs scripts/ci-changed-selection.test.mjs \
      scripts/check-installed-versions.test.mjs scripts/bench/test/*.test.mjs
    audit catalog node scripts/check-catalog.mjs --check
    audit doctor python3 bin/pi-plugins doctor --self-test --offline
    audit handoff node --test pi-auto-unified/autostart/*.test.mjs tests/contracts/handoff-retry.test.mjs
    audit contracts node tests/contracts/contract-check.mjs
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
