#!/usr/bin/env node
/**
 * prepublish-scan —— 发布前扫描「将要进 tarball 的文件集」，命中本机隐私/内部路径就非零退出。
 *
 * 扫的集合**不靠推断**：逐包跑 `npm pack --dry-run --json`，用真实 files 清单（缺省 `files` 时
 * npm 会自己带上的那些也在这份清单里），再按清单读磁盘上的内容。
 *
 * 两档：block（exit 1）/ advisory（只打印；`--strict` 时也算失败）。
 * advisory 只用于 `~/.pi/agent/<通用子目录>` —— agentDir 的默认根是 pi 的通用布局，不是本机私货；
 * 后面接本机私有子路径（wechat-assistant / credentials）才升为 block。
 *
 * 用法：
 *   node scripts/prepublish-scan.mjs [--json] [--strict] [<包目录>...]
 *   node scripts/prepublish-scan.mjs --help
 * 默认包目录 = 根 package.json 的 `workspaces`（全部 12 个包；发版面 = 全部 workspace，缺一个就等于漏检）。
 * 输出 `包: 文件: 行: 命中模式`（行 0 = 文件级/清单级命中），block 数非 0 ⇒ exit 1。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// 默认集合从 workspaces 现读：新增 workspace 自动进扫描面（写死清单一定会漏掉下一个包）。
const DEFAULT_DIRS = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
    return Array.isArray(pkg.workspaces) && pkg.workspaces.length > 0 ? pkg.workspaces : []
  } catch {
    return []
  }
})()
const BLOCK_RULES = [
  { id: 'home-abs', re: /\/home\/(?!<)[A-Za-z0-9._-]+/i, note: '本机家目录绝对路径' },
  { id: 'root', re: /\/root\//, note: 'root 家目录' },
  { id: 'users-abs', re: /\/Users\/(?!<)[A-Za-z0-9._-]+/, note: 'macOS 家目录绝对路径' },
  // 只认 `~/pi-plugins` 这种本机写法：`https://github.com/<owner>/pi-plugins` 是公开仓库地址，不算隐私。
  { id: 'repo-abs', re: /~\/pi-plugins/, note: '本机 monorepo 路径' },
  // 本机私活目录（检出/worktree/外部项目）：`~/work/<repo>`、`~/<name>-suite`。
  { id: 'work-path', re: /~\/work\//, note: '本机 work 目录' },
  { id: 'x-suite', re: /~\/[A-Za-z0-9._-]+-suite\b/, note: '外部项目家目录路径' },
  // `.pi/plans/<slug>/` 才指内部计划；裸 `.pi/plans` 是产品识别的交接指针目录名（pi-auto BRIEF_POINTER_CANDIDATES）。
  { id: 'plans', re: /\.pi\/plans\//, note: '内部计划目录' },
  { id: 'sessions-md', re: /sessions[^\s/]*\.md/i, note: '会话记录文件' },
  { id: 'token-gh', re: /\bgh[po]_[A-Za-z0-9]{16,}/, note: 'GitHub token' },
  { id: 'token-npm', re: /\bnpm_[A-Za-z0-9]{16,}/, note: 'npm token' },
  { id: 'token-sk', re: /\bsk-[A-Za-z0-9_-]{20,}/, note: 'API secret key' },
  { id: 'token-aws', re: /\bAKIA[0-9A-Z]{16}\b/, note: 'AWS access key id' },
  { id: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY/, note: '私钥块' },
  { id: 'phone', re: /(?<![0-9])1[3-9][0-9]{9}(?![0-9])/, note: '硬编码手机号' },
  { id: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, note: '硬编码邮箱' },
  { id: 'creds-path', re: /~\/\.pi\/agent\/(?:wechat-assistant|[^/\s`'"]*credentials)/i, note: '本机凭据路径' },
]

const ADVISORY_RULES = [
  { id: 'agent-dir', re: /~\/\.pi\/agent(?:\/[^\s`'")]*)?/, note: 'agentDir 默认根（通用布局，非本机私货）' },
]

// 文件级：路径本身就不该进 tarball（内容扫不出来）。
const BLOCK_PATH_RULES = [
  { id: 'path-env', re: /(^|\/)\.env(\..*)?$/, note: '.env 文件' },
  { id: 'path-node-modules', re: /(^|\/)node_modules\//, note: 'node_modules' },
  { id: 'path-test', re: /^test\//, note: '测试目录' },
  { id: 'path-dot-pi', re: /^\.pi\//, note: '仓库内部 .pi/' },
]

const PACK_TIMEOUT_MS = 120_000
const MAX_SCAN_BYTES = 2 * 1024 * 1024

function usage() {
  return [
    '用法: node scripts/prepublish-scan.mjs [--json] [--strict] [<包目录>...]',
    '  默认包目录: ' + DEFAULT_DIRS.join(' '),
    '  --json    机器可读输出（gate 用）',
    '  --strict  把 advisory 也算失败',
    '退出码: 0 干净 / 1 有 block（或 --strict 下的 advisory） / 2 用法或环境错误',
  ].join('\n')
}

function parseArgs(argv) {
  const opts = { json: false, strict: false, dirs: [] }
  for (const arg of argv) {
    if (arg === '--json') opts.json = true
    else if (arg === '--strict') opts.strict = true
    else if (arg === '-h' || arg === '--help') { console.log(usage()); process.exit(0) }
    else if (arg.startsWith('-')) { console.error(`未知参数: ${arg}\n${usage()}`); process.exit(2) }
    else opts.dirs.push(arg)
  }
  if (opts.dirs.length === 0) opts.dirs = [...DEFAULT_DIRS]
  return opts
}

/** 真实 tarball 清单：`npm pack --dry-run --json -w <dir>`（files 字段缺省时 npm 自己算的那份）。 */
function packFileList(dir) {
  let out
  try {
    out = execFileSync('npm', ['pack', '--dry-run', '--json', '-w', dir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: PACK_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, npm_config_update_notifier: 'false' },
    })
  } catch (err) {
    throw new Error(`npm pack --dry-run -w ${dir} 失败: ${(err.stderr || err.message || '').toString().trim().split('\n').slice(-3).join(' | ')}`)
  }
  const parsed = JSON.parse(out)
  const entry = Array.isArray(parsed) ? parsed[0] : parsed
  if (!entry || !Array.isArray(entry.files)) throw new Error(`npm pack --dry-run -w ${dir} 输出无 files 清单`)
  return { name: entry.name, version: entry.version, files: entry.files.map((f) => f.path) }
}

/** package.json 里的 author/maintainers/contributors 是**公开联系面**，邮箱不算硬编码泄露。 */
function stripContactFields(text, relPath) {
  if (relPath !== 'package.json') return text
  try {
    const pkg = JSON.parse(text)
    delete pkg.author
    delete pkg.maintainers
    delete pkg.contributors
    return JSON.stringify(pkg, null, 2)
  } catch {
    return text
  }
}

function readText(absPath) {
  let buf
  try {
    buf = readFileSync(absPath)
  } catch {
    return null
  }
  if (buf.length > MAX_SCAN_BYTES) return null
  if (buf.subarray(0, 8192).includes(0)) return null // 二进制（png 等）不按行扫
  return buf.toString('utf8')
}

function scanPackage(dir) {
  const absDir = resolve(REPO_ROOT, dir)
  const { name, version, files } = packFileList(dir)
  const hits = []
  for (const rel of files) {
    for (const rule of BLOCK_PATH_RULES) {
      if (rule.re.test(rel)) hits.push({ tier: 'block', file: rel, line: 0, pattern: rule.id, note: rule.note })
    }
    const raw = readText(join(absDir, rel))
    if (raw === null) continue
    const text = stripContactFields(raw, rel)
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      for (const rule of BLOCK_RULES) {
        if (rule.re.test(lines[i])) hits.push({ tier: 'block', file: rel, line: i + 1, pattern: rule.id, note: rule.note })
      }
      for (const rule of ADVISORY_RULES) {
        if (rule.re.test(lines[i])) hits.push({ tier: 'advisory', file: rel, line: i + 1, pattern: rule.id, note: rule.note })
      }
    }
  }
  return { dir, name, version, fileCount: files.length, hits }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  let reports
  try {
    reports = opts.dirs.map(scanPackage)
  } catch (err) {
    console.error(`prepublish-scan: ${err.message}`)
    process.exit(2)
  }

  const block = reports.flatMap((r) => r.hits.filter((h) => h.tier === 'block').map((h) => ({ pkg: r.dir, ...h })))
  const advisory = reports.flatMap((r) => r.hits.filter((h) => h.tier === 'advisory').map((h) => ({ pkg: r.dir, ...h })))
  const failed = block.length > 0 || (opts.strict && advisory.length > 0)

  if (opts.json) {
    console.log(JSON.stringify({
      packages: reports.map((r) => ({ dir: r.dir, name: r.name, version: r.version, fileCount: r.fileCount, block: r.hits.filter((h) => h.tier === 'block').length, advisory: r.hits.filter((h) => h.tier === 'advisory').length })),
      block, advisory, strict: opts.strict, ok: !failed,
    }, null, 2))
  } else {
    for (const r of reports) {
      const b = r.hits.filter((h) => h.tier === 'block').length
      const a = r.hits.filter((h) => h.tier === 'advisory').length
      console.log(`${r.dir}: ${r.name}@${r.version} — ${r.fileCount} 文件, block=${b}, advisory=${a}`)
      for (const h of r.hits) {
        if (h.tier === 'advisory' && opts.strict === false) console.log(`${r.dir}: ${h.file}: ${h.line}: [advisory] ${h.pattern} (${h.note})`)
        else console.log(`${r.dir}: ${h.file}: ${h.line}: ${h.pattern} (${h.note})`)
      }
    }
    console.log(`\nSUMMARY block=${block.length} advisory=${advisory.length} strict=${opts.strict ? 1 : 0} => ${failed ? 'FAIL' : 'ok'}`)
  }
  process.exit(failed ? 1 : 0)
}

main()
