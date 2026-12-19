#!/usr/bin/env node
/**
 * check-install-surface —— 插件安装面门禁：生产接线必须走 npm 包，不许退回本地工作区草稿。
 *
 * 判据（两条面）：
 *   1) 仓库 SSOT：
 *      - registry.tsv 第 6 列 install 段不许出现本地工作区路径（`settings.json: ../../pi-plugins/...` 等）；
 *      - README.md 不许出现 `../../pi-plugins/...` 安装示例。
 *   2) 本机生产接线（读当前用户家目录；仓外文件，缺 settings.json 时诚实 SKIP，不假红也不假绿）：
 *      - `~/.pi/agent/settings.json`：
 *          a. 任意字符串不许引用本仓库/本地工作区路径（含陈旧 extensionChangelogVersions 键）；
 *          b. packages 里凡是 npm 形态的本仓 workspace 包，必须固定 `@<ver>` 且 == 该包 package.json；
 *          c. packages 里不许有指向本仓 workspace 的本地路径 / file: 条目。
 *      - `~/.pi/agent/mcp.json` 字符串不许引用本仓库/本地工作区路径。
 *      - `~/.pi/agent/extensions/`、`~/.pi/agent/local-packages/` 的软链不许指向 workspace 包目录。
 *      - `~/.pi/agent/bin/`、`~/.local/bin/` 的软链不许指向 workspace 包目录（应指向 npm 安装副本）。
 *      - `~/.config/systemd/user/*.service` 的 ExecStart/WorkingDirectory 等生效行不许指向 workspace 包目录。
 *
 * 用法：
 *   node scripts/check-install-surface.mjs              # 跑仓库 + 本机接线判据
 *   node scripts/check-install-surface.mjs --selftest   # 阴性控制：坏夹具必红、干净夹具不红
 *   node scripts/check-install-surface.mjs --root <dir> --agent-dir <dir> --home <dir>
 * 退出码：0 有 PASS 且无 FAIL / 1 有 FAIL / 77 只有诚实 SKIP / 2 用法错误
 */
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LOCAL_WS_TEXT = /(?:\.\.\/)+pi-plugins|~\/pi-plugins/

function parseArgs(argv) {
	const opts = {
		root: SCRIPT_ROOT,
		home: process.env.HOME || '',
		agentDir: process.env.PI_CODING_AGENT_DIR || '',
		selftest: false,
	}
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i]
		if (a === '--selftest') opts.selftest = true
		else if (a === '--root') opts.root = resolve(argv[++i])
		else if (a === '--agent-dir') opts.agentDir = resolve(argv[++i])
		else if (a === '--home') opts.home = resolve(argv[++i])
		else if (a === '-h' || a === '--help') {
			console.log('用法: node scripts/check-install-surface.mjs [--selftest] [--root dir] [--agent-dir dir] [--home dir]')
			process.exit(0)
		} else {
			console.error(`未知参数: ${a}`)
			process.exit(2)
		}
	}
	if (!opts.home) opts.home = process.env.HOME || ''
	if (!opts.home) {
		console.error('无法确定 HOME（请传 --home 或设置 HOME）')
		process.exit(2)
	}
	if (!opts.agentDir) opts.agentDir = join(opts.home, '.pi', 'agent')
	return opts
}

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, 'utf8'))
	} catch {
		return null
	}
}

function safeRealpath(p) {
	try {
		return realpathSync(p)
	} catch {
		return normalize(resolve(p))
	}
}

function loadWorkspace(root) {
	const rootPkg = readJson(join(root, 'package.json'))
	const byName = new Map()
	const dirs = []
	for (const w of Array.isArray(rootPkg?.workspaces) ? rootPkg.workspaces : []) {
		const man = readJson(join(root, w, 'package.json'))
		if (!man?.name) continue
		const dirAbs = safeRealpath(join(root, w))
		const entry = {
			dir: w,
			dirAbs,
			name: man.name,
			version: man.version,
			bins: Object.keys(man.bin || {}),
		}
		byName.set(man.name, entry)
		dirs.push(entry)
	}
	return { rootAbs: safeRealpath(root), byName, dirs }
}

function pathInside(child, parent) {
	const c = safeRealpath(child)
	const p = safeRealpath(parent)
	return c === p || c.startsWith(p + '/')
}

function insideAnyWorkspaceDir(path, ws) {
	return ws.dirs.some((d) => pathInside(path, d.dirAbs))
}

function referencesRepoText(text, ws) {
	if (typeof text !== 'string') return false
	if (LOCAL_WS_TEXT.test(text)) return true
	if (text.includes(ws.rootAbs)) return true
	return false
}

function walkStrings(value, cb, path = '$') {
	if (typeof value === 'string') {
		cb(value, path)
		return
	}
	if (Array.isArray(value)) {
		value.forEach((v, i) => walkStrings(v, cb, `${path}[${i}]`))
		return
	}
	if (value && typeof value === 'object') {
		for (const [k, v] of Object.entries(value)) {
			cb(k, `${path}.<key>`)
			walkStrings(v, cb, `${path}.${k}`)
		}
	}
}

function checkRepo(opts, ws, add) {
	const regPath = join(opts.root, 'registry.tsv')
	if (!existsSync(regPath)) {
		add.skip('repo:registry', '缺 registry.tsv（公开快照/非开发仓形态）⇒ 无 SSOT 可检')
	} else {
		const problems = []
		const lines = readFileSync(regPath, 'utf8').split('\n')
		for (const line of lines) {
			if (!line.trim() || line.startsWith('#')) continue
			const cols = line.split('\t')
			if (cols.length < 6) continue
			for (const seg of cols[5].split(';').map((s) => s.trim())) {
				if (/^settings\.json:/.test(seg) && /pi-plugins|\.\.\/|~\/|^\s*[/]/.test(seg)) {
					problems.push(`${cols[0]}: ${seg.slice(0, 80)}`)
				} else if (LOCAL_WS_TEXT.test(seg) || seg.includes(ws.rootAbs)) {
					problems.push(`${cols[0]}: ${seg.slice(0, 80)}`)
				}
			}
		}
		if (problems.length) add.bad('repo:registry', `install 列残留本地工作区路径：${problems.slice(0, 3).join(' | ')}`)
		else add.ok('repo:registry', 'registry.tsv 的 install 列无本地工作区路径')
	}

	const readmePath = join(opts.root, 'README.md')
	if (!existsSync(readmePath)) {
		add.skip('repo:readme', '缺 README.md')
	} else {
		const text = readFileSync(readmePath, 'utf8')
		if (text.includes('../../pi-plugins')) add.bad('repo:readme', 'README.md 仍含 ../../pi-plugins 安装路径')
		else add.ok('repo:readme', 'README.md 无本地工作区安装路径')
	}
}

function checkSettings(opts, ws, add) {
	const settingsPath = join(opts.agentDir, 'settings.json')
	if (!existsSync(settingsPath)) {
		add.skip('host:settings', `缺 ${settingsPath}（非本机/CI 检出形态）⇒ 本机接线无从机检`)
		return false
	}
	const settings = readJson(settingsPath)
	if (!settings) {
		add.bad('host:settings', `${settingsPath} 不是合法 JSON`)
		return true
	}
	const localRefs = []
	walkStrings(settings, (str, p) => {
		if (referencesRepoText(str, ws)) localRefs.push(`${p}=${str.slice(0, 80)}`)
	})
	if (localRefs.length) add.bad('host:settings:local-ref', `settings.json 引用本地工作区：${localRefs.slice(0, 3).join(' | ')}`)
	else add.ok('host:settings:local-ref', 'settings.json 无本地工作区路径引用')

	const packages = Array.isArray(settings.packages) ? settings.packages : []
	const pkgProblems = []
	for (const entry of packages) {
		if (typeof entry !== 'string') continue
		if (entry.startsWith('npm:')) {
			const m = /^npm:(@?[^@]+)(?:@(.+))?$/.exec(entry)
			if (!m) {
				pkgProblems.push(`无法解析 npm 条目：${entry}`)
				continue
			}
			const [, name, ver] = m
			const w = ws.byName.get(name)
			if (!w) continue
			if (!ver) pkgProblems.push(`${name} 未固定版本（应为 npm:${name}@${w.version}）`)
			else if (ver !== w.version) pkgProblems.push(`${name} 版本 ${ver} ≠ workspace ${w.version}`)
		} else if (!/^(?:git:|git\+|https?:)/.test(entry)) {
			// 本地路径 / file: 条目：解析后若落在本仓或指向 workspace 包 ⇒ 红
			const raw = entry.startsWith('file:') ? entry.slice(5) : entry
			let p = raw.startsWith('~/') ? join(opts.home, raw.slice(2)) : raw
			if (!isAbsolute(p)) p = resolve(opts.agentDir, p)
			const inside = pathInside(p, ws.rootAbs) || insideAnyWorkspaceDir(p, ws)
			const man = readJson(join(p, 'package.json'))
			const isWsPkg = man?.name && ws.byName.has(man.name)
			if (inside || isWsPkg) pkgProblems.push(`本地工作区条目：${entry}`)
		}
	}
	if (pkgProblems.length) add.bad('host:settings:packages', pkgProblems.slice(0, 3).join(' | '))
	else add.ok('host:settings:packages', `settings.packages ${packages.length} 条：本仓包均为 npm:<pkg>@<版本> 且版本一致`)

	const ev = settings.extensionChangelogVersions
	if (ev && typeof ev === 'object') {
		const stale = Object.keys(ev).filter((k) => LOCAL_WS_TEXT.test(k) || k.includes(ws.rootAbs))
		if (stale.length) add.bad('host:settings:changelog', `extensionChangelogVersions 残留本地工作区键 ${stale.length} 个`)
	}
	return true
}

function checkMcp(opts, ws, add) {
	const mcpPath = join(opts.agentDir, 'mcp.json')
	if (!existsSync(mcpPath)) {
		add.skip('host:mcp', `缺 ${mcpPath}`)
		return
	}
	const mcp = readJson(mcpPath)
	if (!mcp) {
		add.bad('host:mcp', `${mcpPath} 不是合法 JSON`)
		return
	}
	const hits = []
	walkStrings(mcp, (str, p) => {
		if (referencesRepoText(str, ws)) hits.push(`${p}=${str.slice(0, 90)}`)
	})
	if (hits.length) add.bad('host:mcp', `mcp.json 引用本地工作区：${hits.slice(0, 3).join(' | ')}`)
	else add.ok('host:mcp', 'mcp.json 无本地工作区路径引用')
}

function checkSymlinkDirs(opts, ws, add) {
	const dirs = [
		['agent-bin', join(opts.agentDir, 'bin')],
		['local-bin', join(opts.home, '.local', 'bin')],
		['agent-extensions', join(opts.agentDir, 'extensions')],
		['agent-local-packages', join(opts.agentDir, 'local-packages')],
	]
	for (const [id, dir] of dirs) {
		if (!existsSync(dir)) {
			add.skip(`host:${id}`, `缺目录 ${dir}`)
			continue
		}
		let entries = []
		try {
			entries = readdirSync(dir)
		} catch {
			add.skip(`host:${id}`, `目录不可读 ${dir}`)
			continue
		}
		const hits = []
		for (const name of entries) {
			const p = join(dir, name)
			let st
			try {
				st = lstatSync(p)
			} catch {
				continue
			}
			if (!st.isSymbolicLink()) continue
			const target = resolve(dir, readlinkSync(p))
			if (insideAnyWorkspaceDir(target, ws) || pathInside(target, ws.rootAbs)) {
				hits.push(`${name} -> ${target}`)
			}
		}
		if (hits.length) add.bad(`host:${id}`, `软链仍指向本地工作区：${hits.slice(0, 3).join(' | ')}`)
		else add.ok(`host:${id}`, `${entries.filter((n) => { try { return lstatSync(join(dir, n)).isSymbolicLink() } catch { return false } }).length} 个软链均不指向本地工作区`)
	}
}

function checkSystemd(opts, ws, add) {
	const unitDir = join(opts.home, '.config', 'systemd', 'user')
	if (!existsSync(unitDir)) {
		add.skip('host:systemd', `缺目录 ${unitDir}`)
		return
	}
	const units = readdirSync(unitDir).filter((n) => n.endsWith('.service'))
	if (!units.length) {
		add.skip('host:systemd', '无 .service 单元')
		return
	}
	const hits = []
	for (const name of units) {
		const p = join(unitDir, name)
		let text
		try {
			text = readFileSync(p, 'utf8')
		} catch {
			continue
		}
		for (const line of text.split('\n')) {
			const s = line.trim()
			if (!s || s.startsWith('#') || s.startsWith(';')) continue
			if (!/^(ExecStart|ExecStartPre|ExecStartPost|WorkingDirectory|Environment|EnvironmentFile)=/.test(s)) continue
			const body = s.slice(s.indexOf('=') + 1)
			for (const rawTok of body.split(/[\s'"]+/).filter(Boolean)) {
				let tok = rawTok.replace(/%h/g, opts.home).replace(/%%/g, '%').replace(/^-/, '')
				if (!tok.startsWith('/')) continue
				const rp = safeRealpath(tok)
				if (insideAnyWorkspaceDir(rp, ws)) {
					hits.push(`${name}:${s.slice(0, 110)}`)
					break
				}
			}
		}
	}
	if (hits.length) add.bad('host:systemd', `单元生效行指向本地工作区：${hits.slice(0, 2).join(' | ')}`)
	else add.ok('host:systemd', `${units.length} 个用户单元生效行均不指向本地工作区`)
}

function runChecks(opts) {
	const ws = loadWorkspace(opts.root)
	const counters = { pass: 0, fail: 0, skip: 0, fails: [] }
	const add = {
		ok(id, msg) {
			counters.pass += 1
			console.log(`OK ${id}${msg ? ` ${msg}` : ''}`)
		},
		bad(id, msg) {
			counters.fail += 1
			counters.fails.push(`${id}: ${msg}`)
			console.log(`FAIL ${id} ${msg}`)
		},
		skip(id, msg) {
			counters.skip += 1
			console.log(`SKIP ${id} ${msg}`)
		},
	}
	checkRepo(opts, ws, add)
	const hasSettings = checkSettings(opts, ws, add)
	if (hasSettings) {
		checkMcp(opts, ws, add)
		checkSymlinkDirs(opts, ws, add)
		checkSystemd(opts, ws, add)
	} else {
		add.skip('host:other', 'settings.json 缺失 ⇒ 本机接线整体跳过')
	}
	console.log(`SUMMARY pass=${counters.pass} fail=${counters.fail} skip=${counters.skip}`)
	return counters
}

function makeFixture(base) {
	const root = join(base, 'repo')
	const home = join(base, 'home')
	const agentDir = join(home, '.pi', 'agent')
	const pkgDir = join(root, 'pkg-a')
	for (const d of [pkgDir, join(pkgDir, 'bin'), agentDir, join(agentDir, 'bin'), join(home, '.local', 'bin'), join(home, '.config', 'systemd', 'user')]) {
		mkdirSync(d, { recursive: true })
	}
	writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, workspaces: ['pkg-a'] }))
	writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'pi-a', version: '1.0.0', pi: { extensions: ['./ext.ts'] }, bin: { 'pi-a': './bin/pi-a.mjs' } }))
	writeFileSync(join(root, 'README.md'), '# fixture\n')
	writeFileSync(join(root, 'registry.tsv'), '# fixture\npi-a\t自研插件\t~/pi-plugins/pkg-a\t-\t-\tnpm:pi-a@1.0.0\t活跃\tsummary\n')
	writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ packages: ['npm:pi-a@1.0.0'], extensionChangelogVersions: { '{"source":"npm:pi-a@1.0.0","scope":"user"}': '1.0.0' } }))
	writeFileSync(join(agentDir, 'mcp.json'), JSON.stringify({ mcpServers: {} }))
	const npmBin = join(home, '.local', 'share', 'pi-node', 'current', 'lib', 'node_modules', 'pi-a', 'bin', 'pi-a.mjs')
	mkdirSync(dirname(npmBin), { recursive: true })
	writeFileSync(npmBin, '#!/usr/bin/env node\n')
	return { root, home, agentDir, pkgDir, npmBin }
}

function selftest() {
	const tmp = mkdtempSync(join(tmpdir(), 'install-surface-selftest-'))
	const failures = []
	const quietRun = (opts) => {
		const logs = []
		const orig = console.log
		console.log = (...a) => logs.push(a.join(' '))
		try {
			const r = runChecks(opts)
			return { ...r, logs }
		} finally {
			console.log = orig
		}
	}
	const expectClean = (label, mutate) => {
		const base = mkdtempSync(join(tmp, 'clean-'))
		const f = makeFixture(base)
		if (mutate) mutate(f)
		const r = quietRun({ root: f.root, home: f.home, agentDir: f.agentDir })
		if (r.fail !== 0) failures.push(`${label}: 期望干净但报红：${r.fails.join(' | ')}`)
		else console.log(`OK selftest:${label}`)
	}
	const expectBad = (label, needle, mutate) => {
		const base = mkdtempSync(join(tmp, 'bad-'))
		const f = makeFixture(base)
		mutate(f)
		const r = quietRun({ root: f.root, home: f.home, agentDir: f.agentDir })
		if (r.fail === 0) failures.push(`${label}: 期望报红但没有 FAIL（假绿）`)
		else if (needle && !r.fails.join(' ').includes(needle)) failures.push(`${label}: 报红原因不含 ${needle}：${r.fails.join(' | ')}`)
		else console.log(`OK selftest:${label}（fail=${r.fail}）`)
	}
	try {
		expectClean('干净夹具')
		expectBad('settings 本地路径', 'host:settings', (f) => {
			writeFileSync(join(f.agentDir, 'settings.json'), JSON.stringify({ packages: ['../../pi-plugins/pkg-a'] }))
		})
		expectBad('settings npm 版本不符', 'host:settings:packages', (f) => {
			writeFileSync(join(f.agentDir, 'settings.json'), JSON.stringify({ packages: ['npm:pi-a@0.9.0'] }))
		})
		expectBad('settings 陈旧本地 changelog 键', 'host:settings:changelog', (f) => {
			const p = join(f.agentDir, 'settings.json')
			const s = JSON.parse(readFileSync(p, 'utf8'))
			s.extensionChangelogVersions = { '{"source":"../../pi-plugins/pkg-a","scope":"user"}': '1.0.0' }
			writeFileSync(p, JSON.stringify(s))
		})
		expectBad('registry 本地 install 段', 'repo:registry', (f) => {
			writeFileSync(join(f.root, 'registry.tsv'), 'pi-a\t自研插件\t~/pi-plugins/pkg-a\t-\t-\tsettings.json: ../../pi-plugins/pkg-a ; npm:pi-a@1.0.0\t活跃\tsummary\n')
		})
		expectBad('README 本地路径', 'repo:readme', (f) => {
			writeFileSync(join(f.root, 'README.md'), 'install: ../../pi-plugins/pkg-a\n')
		})
		expectBad('mcp 本地路径', 'host:mcp', (f) => {
			writeFileSync(join(f.agentDir, 'mcp.json'), JSON.stringify({ mcpServers: { a: { args: [join(f.root, 'pkg-a', 'bin', 'x.mjs')] } } }))
		})
		expectBad('bin 软链指向工作区', 'host:agent-bin', (f) => {
			const target = join(f.pkgDir, 'bin', 'pi-a.mjs')
			writeFileSync(target, '#!/usr/bin/env node\n')
			symlinkSync(target, join(f.agentDir, 'bin', 'pi-a'))
		})
		expectBad('systemd ExecStart 指向工作区', 'host:systemd', (f) => {
			const target = join(f.pkgDir, 'bin', 'pi-a.mjs')
			writeFileSync(target, '#!/usr/bin/env node\n')
			writeFileSync(join(f.home, '.config', 'systemd', 'user', 'pi-a.service'), `[Service]\nExecStart=/usr/bin/node ${target} run\n`)
		})
		if (failures.length) {
			for (const x of failures) console.error(`FAIL selftest ${x}`)
			console.log(`SUMMARY selftest pass=${failures.length ? 0 : 1} fail=${failures.length}`)
			return 1
		}
		console.log('SUMMARY selftest pass=1 fail=0')
		return 0
	} finally {
		rmSync(tmp, { recursive: true, force: true })
	}
}

const opts = parseArgs(process.argv.slice(2))
if (opts.selftest) process.exit(selftest())
const r = runChecks(opts)
if (r.fail > 0) process.exit(1)
if (r.pass === 0) process.exit(77)
process.exit(0)
