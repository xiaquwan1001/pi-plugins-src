# Sourced by job.sh inside the disposable offline audit namespace.
for tool in node npm pi strace python3 git tar jq; do command -v "$tool" >/dev/null || block "missing $tool"; done
[[ $(stat -f -c %T .) == tmpfs && $(stat -f -c %T ../../npm-packages) == tmpfs ]] || block 'private tmpfs required'
[[ $(awk -F: 'NR>2 {gsub(/ /,"",$1);print $1}' /proc/net/dev) == lo ]] || block 'loopback-only network required'
[[ ! -e node_modules && ! -L node_modules && ! -e .npmrc && ! -L .npmrc ]] || exit 1
box=$(mktemp -d)
export HOME=$box/home
mkdir "$HOME" "$box/client"
export npm_config_cache=$box/client npm_config_userconfig=$box/user.npmrc npm_config_globalconfig=$box/global.npmrc
export npm_config_registry=http://127.0.0.1:9/ npm_config_offline=true npm_config_fetch_retries=0
export npm_config_update_notifier=false npm_config_audit=false npm_config_fund=false npm_config_ignore_scripts=true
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
