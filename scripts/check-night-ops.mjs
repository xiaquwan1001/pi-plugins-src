#!/usr/bin/env node
/**
 * check-night-ops —— 平板夜间工作服务（双机接力 + 无人值守）的 plugin 运维面只读盘点门。
 *
 * 为什么有它：夜间服务依赖「插件安装面 + systemd user 单元 + RTC 失效硬口径」三层同时成立；
 * 这些事实散在 settings.json、npm node_modules、~/.config/systemd/user、loginctl 与设备上，
 * 只看报告会漏（12-19 重建就只剩 tier A）。本脚本只读，不改任何文件、不启停任何服务。
 *
 * 判据（三层）：
 *   repo   本仓 workspace：13 个夜间接力/无人值守依赖包的元数据 + registry.tsv 发布状态
 *          （`未发布` 的包不能按 npm:<pkg>@<ver> 装进宿主/平板 ⇒ 明确报 FAIL，不假装能装）。
 *   host   宿主（PC，relay role=peer）：settings.packages 期望扩展、npm 安装副本版本、
 *          CLI 入口、linger、systemd user 单元（hub/litellm/relay save+inbox/handoff-watch/taskboard）。
 *   tablet 平板（elden，relay role=primary；只读 `ssh elden`）：
 *          node/pi、settings/npm、CLI、linger、systemd 单元；
 *          硬口径：带 OnCalendar 的 timer 必须 Persistent=false，其 service 必须 After=network-online.target；
 *          relay primary 单元 = pi-relay-save / pi-relay-night / pi-relay-night-take / pi-relay-close。
 *
 * 用法：
 *   node scripts/check-night-ops.mjs                 # repo + host（只读）
 *   node scripts/check-night-ops.mjs --tablet        # 再加平板（ssh elden 只读）
 *   node scripts/check-night-ops.mjs --json          # 机读
 *   node scripts/check-night-ops.mjs --selftest      # 判据阴性控制（坏夹具必红、好夹具必绿）
 * 退出码：0 全过 / 1 有 FAIL / 2 用法错误。
 */
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// 夜间接力/无人值守依赖面（与任务清单一致；lib 包不进 settings.packages，只要求安装副本与版本）。
const PKGS = [
  { dir: 'pi-auto', name: 'pi-auto-unattended', kind: 'ext' },
  { dir: 'pi-auto-core', name: 'pi-auto-core', kind: 'lib' },
  { dir: 'pi-auto-boot', name: 'pi-auto-boot', kind: 'ext' },
  { dir: 'pi-auto-timer', name: 'pi-auto-timer', kind: 'ext' },
  { dir: 'pi-auto-bg', name: 'pi-auto-bg', kind: 'ext' },
  { dir: 'pi-auto-lease', name: 'pi-auto-lease', kind: 'ext' },
  { dir: 'pi-agent-handoff', name: 'pi-agent-handoff', kind: 'ext' },
  { dir: 'pi-peer-agent', name: 'pi-peer-agent', kind: 'ext' },
  { dir: 'pi-mailbox', name: 'pi-mailbox', kind: 'ext' },
  { dir: 'pi-taskboard', name: 'pi-taskboard', kind: 'ext' },
  { dir: 'pi-session-inject', name: 'pi-session-inject', kind: 'lib' },
  { dir: 'pi-session-registry', name: 'pi-session-registry', kind: 'ext' },
  { dir: 'pi-hub-client', name: 'pi-hub-client', kind: 'lib' },
]
const CLI_BINS = ['mailbox-send', 'pi-peer-agent', 'taskboard', 'handoff-watch']

const HOST_UNITS = {
  active: [
    'pi-hub.service',
    'pi-relay-save.timer',
    'pi-relay-inbox.timer',
    'pi-handoff-watch.path',
    'taskboard-pump.timer',
    'taskboard-boot-schedule.timer',
  ],
  // PC 晚上断电：Persistent=true 对 save 是有意的开机补跑；不按平板 RTC 口径判。
  litellmAny: ['litellm-proxy.service', 'ustc-litellm@.service'],
}

const TABLET_TIMERS = [
  { unit: 'pi-relay-save.timer', service: 'pi-relay-save.service', onCalendar: true },
  { unit: 'pi-relay-night.timer', service: 'pi-relay-night.service', onCalendar: true },
  { unit: 'pi-relay-night-take.timer', service: 'pi-relay-night-take.service', onCalendar: true },
  { unit: 'pi-relay-close.timer', service: 'pi-relay-close.service', onCalendar: true },
  { unit: 'taskboard-boot.timer', service: 'taskboard-boot.service', onCalendar: false },
  { unit: 'taskboard-boot-schedule.timer', service: 'taskboard-boot-schedule.service', onCalendar: true },
  { unit: 'taskboard-pump.timer', service: 'taskboard-pump.service', onCalendar: false },
]

function parseArgs(argv) {
  const opts = {
    root: ROOT,
    home: process.env.HOME || homedir(),
    agentDir: '',
    unitDir: '',
    tablet: false,
    tabletHost: 'elden',
    json: false,
    selftest: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--tablet') opts.tablet = true
    else if (a === '--tablet-host') opts.tabletHost = argv[++i]
    else if (a === '--json') opts.json = true
    else if (a === '--selftest') opts.selftest = true
    else if (a === '--home') opts.home = resolve(argv[++i])
    else if (a === '--agent-dir') opts.agentDir = resolve(argv[++i])
    else if (a === '--unit-dir') opts.unitDir = resolve(argv[++i])
    else if (a === '--root') opts.root = resolve(argv[++i])
    else if (a === '-h' || a === '--help') {
      console.log('用法: node scripts/check-night-ops.mjs [--tablet] [--tablet-host <ssh别名>] [--json] [--selftest] [--home dir] [--agent-dir dir] [--unit-dir dir]')
      process.exit(0)
    } else {
      console.error(`未知参数: ${a}`)
      process.exit(2)
    }
  }
  if (!opts.agentDir) opts.agentDir = join(opts.home, '.pi', 'agent')
  if (!opts.unitDir) opts.unitDir = join(opts.home, '.config', 'systemd', 'user')
  return opts
}

function readText(p) {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

function readJson(p) {
  const t = readText(p)
  if (t == null) return null
  try {
    return JSON.parse(t)
  } catch {
    return null
  }
}

function loadWorkspace(root) {
  const rootPkg = readJson(join(root, 'package.json'))
  const byDir = new Map()
  const byName = new Map()
  for (const w of Array.isArray(rootPkg?.workspaces) ? rootPkg.workspaces : []) {
    const man = readJson(join(root, w, 'package.json'))
    if (!man?.name) continue
    const entry = { dir: w, name: man.name, version: man.version, man }
    byDir.set(w, entry)
    byName.set(man.name, entry)
  }
  return { byDir, byName }
}

function registryRows(root) {
  const t = readText(join(root, 'registry.tsv'))
  const rows = []
  if (!t) return rows
  for (const line of t.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue
    const cols = line.split('\t')
    if (cols.length < 6) continue
    const pathCol = cols[2] || ''
    const dir = pathCol.replace(/\/+$/, '').split('/').pop()
    rows.push({ name: cols[0], dir, install: cols[5] })
  }
  return rows
}

function makeReporter() {
  const rows = []
  const counters = { pass: 0, fail: 0, skip: 0 }
  const add = {
    ok(id, msg = '') {
      counters.pass += 1
      rows.push({ level: 'PASS', id, msg })
    },
    bad(id, msg = '') {
      counters.fail += 1
      rows.push({ level: 'FAIL', id, msg })
    },
    skip(id, msg = '') {
      counters.skip += 1
      rows.push({ level: 'SKIP', id, msg })
    },
  }
  return { rows, counters, add }
}

function checkRepo(opts, ws, add) {
  const reg = registryRows(opts.root)
  for (const spec of PKGS) {
    const w = ws.byDir.get(spec.dir)
    if (!w) {
      add.bad(`repo:pkg:${spec.dir}`, `workspace 缺 ${spec.dir}`)
      continue
    }
    if (w.name !== spec.name) {
      add.bad(`repo:pkg:${spec.dir}`, `name=${w.name} 期望 ${spec.name}`)
      continue
    }
    if (spec.kind === 'ext') {
      const exts = w.man?.pi?.extensions
      if (!Array.isArray(exts) || exts.length === 0) {
        add.bad(`repo:pkg:${spec.dir}`, `${w.name}@${w.version} 缺 pi.extensions`)
        continue
      }
      if (w.man?.exports?.['.'] !== exts[0]) {
        add.bad(`repo:pkg:${spec.dir}`, `${w.name} exports["."]=${w.man?.exports?.['.']} ≠ pi.extensions[0]=${exts[0]}`)
        continue
      }
    }
    add.ok(`repo:pkg:${spec.dir}`, `${w.name}@${w.version} kind=${spec.kind}`)
    const row = reg.find((r) => r.dir === spec.dir)
    if (!row) {
      add.bad(`repo:release:${spec.name}`, `registry.tsv 无 ${spec.dir} 行`)
    } else if (/未发布/.test(row.install)) {
      add.bad(`repo:release:${spec.name}`, `install 面未发布：${row.install}`)
    } else {
      add.ok(`repo:release:${spec.name}`, row.install)
    }
  }
}

function extPkgs() {
  return PKGS.filter((p) => p.kind === 'ext')
}
function libPkgs() {
  return PKGS.filter((p) => p.kind === 'lib')
}

function checkSettingsAgainstWorkspace(label, settings, agentDir, ws, add, opts = {}) {
  if (!settings || !Array.isArray(settings.packages)) {
    add.bad(`${label}:settings`, `缺/坏 settings.json（${join(agentDir, 'settings.json')}）`)
    return
  }
  const packages = settings.packages
  for (const spec of extPkgs()) {
    const w = ws.byName.get(spec.name)
    if (!w) continue
    const want = `npm:${spec.name}@${w.version}`
    const hits = packages.filter((p) => typeof p === 'string' && new RegExp(`^npm:${spec.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(@|$)`).test(p))
    if (hits.length === 0) add.bad(`${label}:settings:${spec.name}`, `缺条目 ${want}`)
    else if (!hits.includes(want)) add.bad(`${label}:settings:${spec.name}`, `现为 ${hits.join(',')}，期望 ${want}`)
    else add.ok(`${label}:settings:${spec.name}`, want)
  }
  for (const spec of libPkgs()) {
    const hit = packages.find((p) => typeof p === 'string' && p.startsWith(`npm:${spec.name}@`))
    if (hit) add.bad(`${label}:settings:${spec.name}`, `库包不应进 settings.packages：${hit}`)
  }
  if (opts.skipInstalledCheck) return
  for (const spec of PKGS) {
    const w = ws.byName.get(spec.name)
    if (!w) continue
    const man = readJson(join(agentDir, 'npm', 'node_modules', spec.name, 'package.json'))
    if (!man) add.bad(`${label}:npm:${spec.name}`, `缺安装副本 ${join(agentDir, 'npm', 'node_modules', spec.name)}`)
    else if (man.version !== w.version) add.bad(`${label}:npm:${spec.name}`, `安装 ${man.version} ≠ workspace ${w.version}`)
    else add.ok(`${label}:npm:${spec.name}`, `${man.version}`)
  }
}

function checkBins(label, agentDir, add) {
  for (const name of CLI_BINS) {
    const p = join(agentDir, 'bin', name)
    try {
      const st = statSync(p)
      if (!st.isFile() || !(st.mode & 0o111)) add.bad(`${label}:bin:${name}`, `存在但不可执行 ${p}`)
      else add.ok(`${label}:bin:${name}`, p)
    } catch {
      add.bad(`${label}:bin:${name}`, `缺 ${p}`)
    }
  }
}

function unitPath(unitDir, name) {
  return join(unitDir, name)
}

function enabledLinkExists(unitDir, name) {
  for (const sub of ['timers.target.wants', 'default.target.wants', 'multi-user.target.wants']) {
    const link = join(unitDir, sub, name)
    try {
      if (existsSync(link) || lstatSync(link)) return true
    } catch {
      /* ignore */
    }
  }
  return false
}

/**
 * 单个 timer/service 对的硬口径判据（纯函数，供 selftest 坏夹具自证）：
 *   - timer 文件存在；带 OnCalendar 的 timer 必须有 OnCalendar=，且 Persistent=false；
 *   - service 文件存在，且生效行含 After=...network-online.target（RTC 失效时开机排序硬口径）。
 * 返回 [{ok,msg}]（不直接写 reporter，便于 selftest 注入坏样本）。
 */
export function evaluateTimerPair({ name, timerText, serviceText, onCalendar }) {
  const out = []
  if (timerText == null) {
    out.push({ ok: false, msg: `${name}: 缺 timer 文件` })
  } else {
    if (onCalendar && !/^\s*OnCalendar\s*=/m.test(timerText)) out.push({ ok: false, msg: `${name}: 缺 OnCalendar=` })
    const per = /^\s*Persistent\s*=\s*(\S+)/m.exec(timerText)
    if (!per) out.push({ ok: false, msg: `${name}: 缺 Persistent=false（RTC 失效硬口径）` })
    else if (per[1].toLowerCase() !== 'false') out.push({ ok: false, msg: `${name}: Persistent=${per[1]} ≠ false（RTC 失效硬口径）` })
    if (out.length === 0 || !out.some((x) => x.msg.startsWith(name))) out.push({ ok: true, msg: `${name}: timer 口径满足` })
  }
  if (serviceText == null) {
    out.push({ ok: false, msg: `${name.replace(/\.timer$/, '.service')}: 缺 service 文件` })
  } else {
    const after = /^\s*After\s*=\s*(.+)$/m.exec(serviceText)
    const hasNet = after && /(?:^|\s)network-online\.target(?:\s|$)/.test(after[1])
    if (!hasNet) {
      out.push({
        ok: false,
        msg: `${name.replace(/\.timer$/, '.service')}: After 缺 network-online.target（现为 ${after ? after[1].trim() : '无'}）`,
      })
    } else {
      out.push({ ok: true, msg: `${name.replace(/\.timer$/, '.service')}: After 含 network-online.target` })
    }
  }
  return out
}

function checkUnitAfterNet(serviceName, serviceText) {
  if (serviceText == null) return { ok: false, msg: `${serviceName}: 缺 unit 文件` }
  const after = /^\s*After\s*=\s*(.+)$/m.exec(serviceText)
  const ok = after && /(?:^|\s)network-online\.target(?:\s|$)/.test(after[1])
  return ok
    ? { ok: true, msg: `${serviceName}: After 含 network-online.target` }
    : { ok: false, msg: `${serviceName}: After 缺 network-online.target（现为 ${after ? after[1].trim() : '无'}）` }
}

function runCmd(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: opts.timeoutMs ?? 15000, input: opts.input })
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim(), error: r.error }
}

function checkLinger(label, add, opts) {
  if (opts.lingerOverride != null) {
    if (opts.lingerOverride) add.ok(`${label}:linger`, 'Linger=yes')
    else add.bad(`${label}:linger`, 'Linger=no（不登录不会常驻/定时）')
    return
  }
  const user = process.env.USER || opts.home.split('/').pop()
  const r = runCmd('loginctl', ['show-user', user, '-p', 'Linger'])
  if (r.status === 0 && /Linger=yes/.test(r.stdout)) add.ok(`${label}:linger`, `user=${user} Linger=yes`)
  else if (r.status === 0) add.bad(`${label}:linger`, `user=${user} ${r.stdout || 'Linger=no'}`)
  else add.skip(`${label}:linger`, `loginctl 不可用（${r.error?.code || r.stderr || 'rc=' + r.status}）`)
}

function checkHost(opts, ws, add) {
  const settingsPath = join(opts.agentDir, 'settings.json')
  const settings = readJson(settingsPath)
  if (!settings) {
    add.skip('host:settings', `缺 ${settingsPath} ⇒ 宿主安装面无条件跳过`)
  } else {
    checkSettingsAgainstWorkspace('host', settings, opts.agentDir, ws, add)
    checkBins('host', opts.agentDir, add)
  }

  checkLinger('host', add, opts)

  // 单元存在 + enabled（从 unitDir 的 .wants 软链判；--unitDir 可指向 fixture）。
  const unitDir = opts.unitDir
  for (const unit of HOST_UNITS.active) {
    const p = unitPath(unitDir, unit)
    const text = readText(p)
    if (text == null) add.bad(`host:unit:${unit}`, `缺 ${p}`)
    else if (!enabledLinkExists(unitDir, unit)) add.bad(`host:unit:${unit}`, `未 enable（缺 .wants 软链）`)
    else if (opts.checkActive !== false && !opts.fixtureUnits) {
      const r = runCmd('systemctl', ['--user', 'is-active', unit])
      if (r.stdout === 'active') add.ok(`host:unit:${unit}`, 'enabled + active')
      else add.bad(`host:unit:${unit}`, `enabled 但 ${r.stdout || 'inactive'}`)
    } else add.ok(`host:unit:${unit}`, 'enabled')
  }
  // 宿主 LiteLLM：blue/green 或 proxy 至少一个单元在且 enabled/active（host 现态 blue/green）。
  const litFiles = existsSync(unitDir) ? readdirSync(unitDir).filter((n) => /^(?:litellm-proxy\.service|ustc-litellm@\.service)$/.test(n)) : []
  if (litFiles.length === 0) add.bad('host:litellm', `缺 litellm-proxy.service / ustc-litellm@.service（${unitDir}）`)
  else {
    const proxyActive = runCmd('systemctl', ['--user', 'is-active', 'litellm-proxy.service']).stdout === 'active'
    const tmplEnabled = enabledLinkExists(unitDir, 'ustc-litellm@.service') || enabledLinkExists(unitDir, 'litellm-proxy.service')
    if (proxyActive && tmplEnabled) add.ok('host:litellm', 'litellm-proxy active + 模板已 enable')
    else add.bad('host:litellm', `proxyActive=${proxyActive} enabled=${tmplEnabled}`)
  }
  // 宿主 handoff-watch：path 已启用 + 白名单至少一个工作区开（否则 off+next 永不接手）。
  const allow = (() => {
    try {
      return JSON.parse(readText(join(opts.home, '.pi', 'agent', 'state', 'auto', 'takeover', 'allow.json')) || 'null')
    } catch {
      return null
    }
  })()
  const allowOn = (allow?.workspaces || []).filter((w) => w && w.enabled).length
  if (allowOn > 0) add.ok('host:handoff-watch:allow', `${allowOn} 个工作区 enabled（defaultEnabled=${!!allow.defaultEnabled}）`)
  else add.bad('host:handoff-watch:allow', '无 enabled 工作区（takeover 默认全关）')
}

function remoteProbe(host) {
  const script = `set -u
say() { printf '\\n@@%s@@\\n' "$1"; }
say pi
if [ -x "$HOME/.pi/agent/bin/pi" ]; then "$HOME/.pi/agent/bin/pi" --version 2>&1 || true
else echo MISS; fi
say node
NODE_BIN=$(command -v node 2>/dev/null || true); [ -n "$NODE_BIN" ] || NODE_BIN="$HOME/.local/share/pi-node/current/bin/node"
[ -x "$NODE_BIN" ] && "$NODE_BIN" -v 2>&1 || echo MISS
say linger
loginctl show-user "$USER" -p Linger 2>&1 || true
say home
printf '%s\\n' "$HOME"
say settings
cat "$HOME/.pi/agent/settings.json" 2>/dev/null || echo __MISS__
say npm
for d in "$HOME/.pi/agent/npm/node_modules"/*; do
  [ -f "$d/package.json" ] || continue
  node -e 'const j=require(process.argv[1]); console.log(j.name+"\\t"+j.version)' "$d/package.json" 2>/dev/null || true
done
say bins
for b in mailbox-send pi-peer-agent taskboard handoff-watch; do
  if [ -x "$HOME/.pi/agent/bin/$b" ]; then echo "$b\\t1"; else echo "$b\\t0"; fi
done
say units
for u in pi-hub.service pi-relay-save.timer pi-relay-save.service pi-relay-night.timer pi-relay-night.service pi-relay-night-take.timer pi-relay-night-take.service pi-relay-close.timer pi-relay-close.service pi-handoff-watch.path pi-handoff-watch.service taskboard-boot.timer taskboard-boot.service taskboard-boot-schedule.timer taskboard-boot-schedule.service taskboard-pump.timer taskboard-pump.service ustc-litellm.service ustc-litellm@.service litellm-proxy.service; do
  f="$HOME/.config/systemd/user/$u"
  if [ -f "$f" ]; then
    echo "@@file $u"
    cat "$f"
  fi
done
say enabled
for sub in timers.target.wants default.target.wants; do
  for f in "$HOME/.config/systemd/user/$sub"/*; do
    [ -e "$f" ] || continue
    printf '%s\\t%s\\n' "$sub" "$(basename "$f")"
  done
done
say extra
[ -x "$HOME/pi-relay/bin/pi-relay" ] && echo relay_bin=1 || echo relay_bin=0
[ -d "$HOME/repos" ] && echo repos_dir=1 || echo repos_dir=0
[ -d "$HOME/litellm" ] && echo litellm_dir=1 || echo litellm_dir=0
[ -s "$HOME/.pi/agent/state/auto/takeover/allow.json" ] && echo allow_json=1 || echo allow_json=0
say done
`
  const r = runCmd('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, 'bash', '-s'], { input: script, timeoutMs: 30000 })
  if (r.status !== 0) return { error: r.stderr || `ssh rc=${r.status}` }
  const out = { pi: '', node: '', linger: '', home: '', settingsText: '', npm: new Map(), bins: {}, units: new Map(), enabled: new Set(), extra: {} }
  let section = ''
  let file = null
  for (const line of r.stdout.split('\n')) {
    const m = /^@@(.+)@@$/.exec(line)
    if (m) {
      section = m[1]
      file = null
      continue
    }
    const fm = /^@@file (.+)$/.exec(line)
    if (fm) {
      file = fm[1]
      out.units.set(file, '')
      continue
    }
    if (file) {
      out.units.set(file, (out.units.get(file) || '') + line + '\n')
      continue
    }
    if (!line.trim()) continue
    if (section === 'pi') out.pi = line.trim()
    else if (section === 'node') out.node = line.trim()
    else if (section === 'linger') out.linger = line.trim()
    else if (section === 'home') out.home = line.trim()
    else if (section === 'settings') out.settingsText += line + '\n'
    else if (section === 'npm') {
      const [n, v] = line.split('\t')
      if (n) out.npm.set(n, v)
    } else if (section === 'bins') {
      const [n, ok] = line.split('\t')
      if (n) out.bins[n] = ok === '1'
    } else if (section === 'enabled') {
      const [sub, name] = line.split('\t')
      if (sub && name) out.enabled.add(name)
    } else if (section === 'extra') {
      const [k, v] = line.split('=')
      if (k) out.extra[k] = v
    }
  }
  return out
}

function checkTablet(opts, ws, add) {
  const t = remoteProbe(opts.tabletHost)
  if (t.error) {
    add.skip('tablet:ssh', `无法只读连接 ${opts.tabletHost}：${t.error.slice(0, 120)}`)
    return
  }
  // node / pi
  if (/^MISS$/.test(t.node)) add.bad('tablet:node', '缺 node（PATH/pi-node）')
  else add.ok('tablet:node', t.node)
  if (/^MISS$/.test(t.pi)) add.bad('tablet:pi', '缺 ~/.pi/agent/bin/pi')
  else if (/^1\.(?:9\.1|10\.\d+)/.test(t.pi)) add.ok('tablet:pi', `pi ${t.pi}`)
  else add.bad('tablet:pi', `pi 版本 ${t.pi}（要求 1.9.1/1.10.x 兼容面）`)

  if (t.linger === 'Linger=yes') add.ok('tablet:linger', t.linger)
  else add.bad('tablet:linger', t.linger || 'Linger=no（不登录不会常驻/定时）')

  // settings + 安装副本
  const settings = t.settingsText && !t.settingsText.includes('__MISS__') ? (() => { try { return JSON.parse(t.settingsText) } catch { return null } })() : null
  if (!settings) {
    add.bad('tablet:settings', '缺 ~/.pi/agent/settings.json')
    for (const spec of extPkgs()) add.bad(`tablet:settings:${spec.name}`, 'settings 缺失连带 MISS')
  } else {
    checkSettingsAgainstWorkspace('tablet', settings, join(t.home || '/home/xuqianhui1001', '.pi', 'agent'), ws, { ...add }, { skipInstalledCheck: true })
    // checkSettingsAgainstWorkspace 用 opts.agentDir 只读 settings；安装副本单独用远端 npm 面判。
  }
  for (const spec of PKGS) {
    const w = ws.byName.get(spec.name)
    if (!w) continue
    const ver = t.npm.get(spec.name)
    if (!ver) add.bad(`tablet:npm:${spec.name}`, '缺安装副本')
    else if (ver !== w.version) add.bad(`tablet:npm:${spec.name}`, `安装 ${ver} ≠ workspace ${w.version}`)
    else add.ok(`tablet:npm:${spec.name}`, ver)
  }
  for (const b of CLI_BINS) {
    if (t.bins[b]) add.ok(`tablet:bin:${b}`, '可执行')
    else add.bad(`tablet:bin:${b}`, '缺/不可执行 ~/.pi/agent/bin/' + b)
  }
  if (t.extra.relay_bin === '1') add.ok('tablet:relay-dir', '~/pi-relay/bin/pi-relay 可执行')
  else add.bad('tablet:relay-dir', '缺 ~/pi-relay/bin/pi-relay')
  if (t.extra.repos_dir === '1') add.ok('tablet:repos', '~/repos 在')
  else add.bad('tablet:repos', '缺 ~/repos')
  if (t.extra.litellm_dir === '1') add.ok('tablet:litellm-dir', '~/litellm 在')
  else add.bad('tablet:litellm-dir', '缺 ~/litellm')

  const hasUnit = (u) => t.units.has(u)
  const unitText = (u) => (t.units.has(u) ? t.units.get(u) : null)

  // hub / litellm 单元
  const hubSvc = unitText('pi-hub.service')
  if (!hubSvc) add.bad('tablet:unit:pi-hub.service', '缺 unit 文件')
  else {
    const a = checkUnitAfterNet('pi-hub.service', hubSvc)
    if (a.ok) add.ok('tablet:unit:pi-hub.service', 'After network-online + file 在')
    else add.bad('tablet:unit:pi-hub.service', a.msg)
    if (t.enabled.has('pi-hub.service')) add.ok('tablet:enabled:pi-hub.service', 'enabled')
    else add.bad('tablet:enabled:pi-hub.service', '未 enable')
  }
  const litHit = ['ustc-litellm.service', 'ustc-litellm@.service', 'litellm-proxy.service'].find((u) => hasUnit(u))
  if (!litHit) add.bad('tablet:litellm', '缺 ustc-litellm.service / ustc-litellm@.service / litellm-proxy.service')
  else {
    const a = checkUnitAfterNet(litHit, unitText(litHit))
    if (a.ok) add.ok('tablet:litellm', `${litHit} After network-online`)
    else add.bad('tablet:litellm', a.msg)
    if (t.enabled.has(litHit) || t.enabled.has('litellm-proxy.service')) add.ok('tablet:enabled:litellm', `${litHit} enabled`)
    else add.bad('tablet:enabled:litellm', `${litHit} 未 enable`)
  }
  // handoff-watch
  if (t.enabled.has('pi-handoff-watch.path') && hasUnit('pi-handoff-watch.path')) add.ok('tablet:unit:pi-handoff-watch.path', 'file 在 + enabled')
  else add.bad('tablet:unit:pi-handoff-watch.path', '缺/未 enable')
  const hwSvc = unitText('pi-handoff-watch.service')
  if (!hwSvc) add.bad('tablet:unit:pi-handoff-watch.service', '缺 unit 文件')
  else {
    const a = checkUnitAfterNet('pi-handoff-watch.service', hwSvc)
    if (a.ok) add.ok('tablet:unit:pi-handoff-watch.service', 'After network-online')
    else add.bad('tablet:unit:pi-handoff-watch.service', a.msg)
  }
  if (t.extra.allow_json === '1') add.ok('tablet:handoff-watch:allow', 'allow.json 在')
  else add.bad('tablet:handoff-watch:allow', '缺 allow.json（默认全关，off+next 不会被接手）')

  // timer 硬口径（RTC 失效）
  for (const pair of TABLET_TIMERS) {
    const timerText = unitText(pair.unit)
    const serviceText = unitText(pair.service)
    const checks = evaluateTimerPair({ name: pair.unit, timerText, serviceText, onCalendar: pair.onCalendar })
    for (const c of checks) {
      if (c.ok) add.ok(`tablet:timer:${pair.unit}`, c.msg)
      else add.bad(`tablet:timer:${pair.unit}`, c.msg)
    }
    if (timerText != null) {
      if (t.enabled.has(pair.unit)) add.ok(`tablet:enabled:${pair.unit}`, 'enabled')
      else add.bad(`tablet:enabled:${pair.unit}`, '未 enable')
    }
  }
}

function runAll(opts) {
  const ws = loadWorkspace(opts.root)
  const { rows, counters, add } = makeReporter()
  checkRepo(opts, ws, add)
  checkHost(opts, ws, add)
  if (opts.tablet) checkTablet(opts, ws, add)
  return { rows, counters }
}

function selftest() {
  const failures = []
  let total = 0
  const expect = (label, cond, detail = '') => {
    total += 1
    if (cond) console.log(`OK selftest:${label}`)
    else failures.push(`${label}${detail ? ': ' + detail : ''}`)
  }
  const goodTimer = '[Timer]\nOnCalendar=*-*-* 23:00:00\nPersistent=false\n'
  const goodService = '[Unit]\nAfter=network-online.target\n[Service]\nType=oneshot\n'
  const okRes = evaluateTimerPair({ name: 'x.timer', timerText: goodTimer, serviceText: goodService, onCalendar: true })
  expect('好 timer/service 全绿', okRes.every((x) => x.ok), JSON.stringify(okRes))

  const badPer = evaluateTimerPair({ name: 'x.timer', timerText: '[Timer]\nOnCalendar=*:0/5\nPersistent=true\n', serviceText: goodService, onCalendar: true })
  expect('Persistent=true 必红', badPer.some((x) => !x.ok && /Persistent=true/.test(x.msg)), JSON.stringify(badPer))

  const badAfter = evaluateTimerPair({ name: 'x.timer', timerText: goodTimer, serviceText: '[Unit]\nAfter=pi-hub.service\n[Service]\nType=oneshot\n', onCalendar: true })
  expect('After 缺 network-online 必红', badAfter.some((x) => !x.ok && /network-online/.test(x.msg)), JSON.stringify(badAfter))

  const badCalendar = evaluateTimerPair({ name: 'x.timer', timerText: '[Timer]\nPersistent=false\n', serviceText: goodService, onCalendar: true })
  expect('缺 OnCalendar 必红', badCalendar.some((x) => !x.ok && /OnCalendar/.test(x.msg)), JSON.stringify(badCalendar))

  // settings / npm 判据：用临时 workspace 对象直接验（不写盘、不联网）。
  const ws = {
    byDir: new Map(PKGS.map((p) => [p.dir, { dir: p.dir, name: p.name, version: '9.9.9' }])),
    byName: new Map(PKGS.map((p) => [p.name, { dir: p.dir, name: p.name, version: '9.9.9' }])),
  }
  const runSettings = (packages, agentDir) => {
    const { counters, add } = makeReporter()
    checkSettingsAgainstWorkspace('t', { packages }, agentDir, ws, add, { skipInstalledCheck: true })
    return counters
  }
  const goodPkgs = extPkgs().map((p) => `npm:${p.name}@9.9.9`)
  const c1 = runSettings(goodPkgs, '/nonexistent')
  expect('好 settings 全绿', c1.fail === 0 && c1.pass === extPkgs().length, JSON.stringify(c1))

  const c2 = runSettings(goodPkgs.filter((x) => !x.startsWith('npm:pi-auto-boot@')), '/nonexistent')
  expect('缺 pi-auto-boot 必红', c2.fail === 1, JSON.stringify(c2))

  const c3 = runSettings(goodPkgs.map((x) => (x.startsWith('npm:pi-auto-unattended@') ? 'npm:pi-auto-unattended@1.0.0' : x)), '/nonexistent')
  expect('版本漂移必红', c3.fail === 1, JSON.stringify(c3))

  const c4 = runSettings([...goodPkgs, 'npm:pi-auto-core@9.9.9'], '/nonexistent')
  expect('库包进 settings 必红', c4.fail === 1, JSON.stringify(c4))

  if (failures.length) {
    for (const f of failures) console.error(`FAIL selftest:${f}`)
    console.error(`SUMMARY selftest total=${total} failures=${failures.length}`)
    process.exit(1)
  }
  console.log(`SUMMARY selftest pass=${total} failures=0`)
}

const opts = parseArgs(process.argv.slice(2))
if (opts.selftest) selftest()
else {
  const { rows, counters } = runAll(opts)
  if (opts.json) {
    console.log(JSON.stringify({ counters, rows }, null, 2))
  } else {
    for (const r of rows) console.log(`${r.level} ${r.id}${r.msg ? ' ' + r.msg : ''}`)
    console.log(`SUMMARY pass=${counters.pass} fail=${counters.fail} skip=${counters.skip}`)
  }
  process.exit(counters.fail > 0 ? 1 : 0)
}
