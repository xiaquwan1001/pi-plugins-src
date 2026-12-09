#!/usr/bin/env node
/**
 * prepublish-scan —— 发布面扫描：命中本机隐私/内部路径就非零退出。
 *
 * 规则表本身在 `scripts/private-patterns.mjs`（单一真源；export 脚本的通用化替换表同源）。
 * 三种扫描面：
 *   1) tarball 清单（默认）：逐包跑 `npm pack --dry-run --json`，用真实 files 清单读磁盘内容，
 *      再按 `PATH_RULES` / `JSON_RULES` / 内容规则判。扫的集合**不靠推断**。
 *   2) `--scan-dir <目录>`：整树扫描（公开快照导出用），不跑 npm。
 *   3) `--self-test`：对每条规则的坏样本断言「必须红」，对干净样本断言「必须不红」（阴性控制）。
 *
 * 两档：block（exit 1）/ advisory（只打印；`--strict` 时也算失败）。
 * advisory 只用于 `~/.pi/agent/<通用布局>`（agentDir 默认根）与「无法扫描的二进制/超大文件」：
 * 前者是 pi 的产品布局不是本机私货；后者必须显式报出来，不许静默跳过。
 *
 * 用法：
 *   node scripts/prepublish-scan.mjs [--json] [--strict] [<包目录>...]
 *   node scripts/prepublish-scan.mjs --scan-dir <目录>
 *   node scripts/prepublish-scan.mjs --self-test
 *   node scripts/prepublish-scan.mjs --help
 * 默认包目录 = 根 package.json 的 `workspaces`（全部 12 个包；发版面 = 全部 workspace，缺一个就等于漏检）。
 * 退出码：0 干净 / 1 有 block（或 --strict 下的 advisory / 自测失败） / 2 用法或环境错误。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { SELF_ALLOW_FILES, SELF_TEST_EXTRA, jsonHits, lineHits, loadRules } from './private-patterns.mjs'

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

const PACK_TIMEOUT_MS = 120_000
const MAX_SCAN_BYTES = 2 * 1024 * 1024
const STRINGS_TIMEOUT_MS = 30_000
const IMAGE_EXT = /\.(?:png|jpe?g|gif|bmp|ico|webp)$/i

function usage() {
  return [
    '用法: node scripts/prepublish-scan.mjs [--json] [--strict] [<包目录>...]',
    '      node scripts/prepublish-scan.mjs --scan-dir <目录>   # 整树扫描（公开快照）',
    '      node scripts/prepublish-scan.mjs --self-test         # 规则阴性控制（坏样本必红/干净样本不红）',
    '  默认包目录: ' + DEFAULT_DIRS.join(' '),
    '  --json    机器可读输出（gate 用）',
    '  --strict  把 advisory 也算失败',
    '退出码: 0 干净 / 1 有 block（或 --strict 下的 advisory） / 2 用法或环境错误',
  ].join('\n')
}

function parseArgs(argv) {
  const opts = { json: false, strict: false, dirs: [], scanDir: null, selfTest: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') opts.json = true
    else if (arg === '--strict') opts.strict = true
    else if (arg === '--self-test') opts.selfTest = true
    else if (arg === '--scan-dir') {
      opts.scanDir = argv[++i]
      if (!opts.scanDir) {
        console.error(`--scan-dir 需要目录参数\n${usage()}`)
        process.exit(2)
      }
    } else if (arg === '-h' || arg === '--help') {
      console.log(usage())
      process.exit(0)
    } else if (arg.startsWith('-')) {
      console.error(`未知参数: ${arg}\n${usage()}`)
      process.exit(2)
    } else opts.dirs.push(arg)
  }
  if (!opts.scanDir && !opts.selfTest && opts.dirs.length === 0) opts.dirs = [...DEFAULT_DIRS]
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
  if (basename(relPath) !== 'package.json') return text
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

/** `strings` 抽二进制里的字面量：png 的 tEXt/iTXt 段与内嵌文本都过同一组规则。 */
function stringsText(absPath) {
  try {
    return execFileSync('strings', ['-a', absPath], {
      encoding: 'utf8',
      timeout: STRINGS_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    return null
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

/**
 * 扫一个文件（tarball 与整树共用）。
 * - 文本：逐行过 contentRules；package.json 另跑 JSON_RULES。
 * - 二进制：图片走 `strings` 再跑同一组规则；其余/超大 ⇒ advisory「未扫描」，不再静默跳过（G-13）。
 */
function scanFile(absPath, relPath, rules, hits) {
  const raw = readText(absPath)
  if (raw === null) {
    if (IMAGE_EXT.test(relPath)) {
      const text = stringsText(absPath)
      if (text === null) {
        hits.push({ tier: 'advisory', file: relPath, line: 0, pattern: 'binary-unscanned', note: '二进制未扫描（strings 不可用）' })
        return
      }
      scanLines(text, relPath, rules, hits)
      return
    }
    hits.push({ tier: 'advisory', file: relPath, line: 0, pattern: 'binary-unscanned', note: '二进制/超大文件未扫描' })
    return
  }
  const text = stripContactFields(raw, relPath)
  scanLines(text, relPath, rules, hits)
  for (const hit of jsonHits(relPath, raw)) hits.push({ ...hit, file: relPath, line: 0 })
}

function scanLines(text, relPath, rules, hits) {
  const licenseFile = /(^|\/)LICENSE(?:\.md|\.txt)?$/i.test(relPath)
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    for (const hit of lineHits(lines[i], rules, { licenseLine: licenseFile })) {
      hits.push({ ...hit, file: relPath, line: i + 1 })
    }
  }
}

function scanPackage(dir, rules) {
  const absDir = resolve(REPO_ROOT, dir)
  const { name, version, files } = packFileList(dir)
  const hits = []
  for (const rel of files) {
    for (const rule of rules.pathRules) {
      if (rule.re.test(rel)) hits.push({ tier: 'block', file: rel, line: 0, pattern: rule.id, note: rule.note })
    }
    scanFile(join(absDir, rel), rel, [...rules.contentRules, ...rules.advisoryRules], hits)
  }
  return { dir, name, version, fileCount: files.length, hits }
}

function walk(dir, rel = '', out = []) {
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.name === '.git') continue
    if (entry.isDirectory()) walk(dir, next, out)
    else if (entry.isFile()) out.push(next)
  }
  return out
}

function scanTree(dir, rules) {
  const hits = []
  const files = walk(dir)
  for (const rel of files) {
    if (SELF_ALLOW_FILES.has(rel)) continue // 规则源自带坏样本（通用形态/假名，无本机数据）
    scanFile(join(dir, rel), rel, [...rules.contentRules, ...rules.advisoryRules], hits)
  }
  return { dir, files, hits }
}

// ───────────────────────────── --self-test ─────────────────────────────

/**
 * 每条规则一个最小坏样本（必须红），加一组干净样本（必须不红）。
 * 阴性控制的意义：证明规则不是「写宽了才全绿」；故意改坏一条正则 ⇒ 这里必须 fail>0。
 */
const CLEAN_LINES = [
  'Copyright (c) 2026 Qianhui Xu', // 刻意公开的署名形态
  '~/.pi/agent/mailbox/presence/x.json',
  '~/.pi/agent/settings.json 的 packages 字段',
  '~/.cache/x/generated/a.ts', // 单字母通用占位
  '~/.cache/pi-hub/uploads/a.png', // hub 契约根（双根之一）
  'server.listen(0, "127.0.0.1")',
  'http://127.0.0.1:9/steal', // discard 端口
  'session 01234567-89ab-cdef-0123-456789abcdef',
  'phone 17000000000', // 测试假号
  'chat u@im.wechat',
  'see docs/demo.png and --pid 12345',
]

function selfTest(rules) {
  const cases = []
  const all = [...rules.contentRules, ...rules.advisoryRules]
  for (const rule of [...rules.contentRules, ...rules.advisoryRules, ...rules.pathRules, ...rules.jsonRules]) {
    if (rule.sample === undefined) continue
    const sample = typeof rule.sample === 'string' ? rule.sample : JSON.stringify(rule.sample)
    let actual
    if (rules.pathRules.includes(rule)) actual = rule.re.test(sample) ? [{ pattern: rule.id }] : []
    else if (rules.jsonRules.includes(rule)) actual = jsonHits(rule.file, sample).filter((h) => h.pattern === rule.id)
    else actual = lineHits(sample, all)
    cases.push({
      name: rule.id,
      ok: actual.some((h) => h.pattern === rule.id),
      detail: `sample=${JSON.stringify(sample)}`,
    })
  }
  for (const line of CLEAN_LINES) {
    const bad = lineHits(line, all).filter((h) => h.tier === 'block')
    cases.push({ name: `clean:${line}`, ok: bad.length === 0, detail: bad.map((h) => h.pattern).join(',') || 'no block' })
  }
  for (const extra of SELF_TEST_EXTRA) {
    const hit = lineHits(extra.line, all).some((h) => h.pattern === extra.pattern)
    cases.push({ name: extra.name, ok: hit === (extra.expect === 'hit'), detail: `expect=${extra.expect} got=${hit ? 'hit' : 'clean'}` })
  }
  const failed = cases.filter((c) => !c.ok)
  for (const c of cases) {
    if (!c.ok) console.log(`FAIL ${c.name} (${c.detail})`)
  }
  console.log(`SELFTEST cases=${cases.length} fail=${failed.length} rules=${all.length + rules.pathRules.length + rules.jsonRules.length}${rules.localLoaded ? ' local=1' : ''}`)
  return failed.length === 0
}

// ───────────────────────────── main ─────────────────────────────

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  let rules
  try {
    rules = await loadRules()
  } catch (err) {
    console.error(`prepublish-scan: 规则装载失败: ${err.message}`)
    process.exit(2)
  }

  if (opts.selfTest) {
    process.exit(selfTest(rules) ? 0 : 1)
  }

  if (opts.scanDir) {
    let report
    try {
      report = scanTree(resolve(opts.scanDir), rules)
    } catch (err) {
      console.error(`prepublish-scan: ${err.message}`)
      process.exit(2)
    }
    const block = report.hits.filter((h) => h.tier === 'block')
    const advisory = report.hits.filter((h) => h.tier === 'advisory')
    if (opts.json) {
      console.log(JSON.stringify({ scanDir: report.dir, fileCount: report.files.length, block, advisory, ok: block.length === 0 }, null, 2))
    } else {
      for (const h of report.hits) {
        console.log(`${h.file}: ${h.line}: ${h.tier === 'advisory' ? '[advisory] ' : ''}${h.pattern} (${h.message ?? h.note})`)
      }
      console.log(`\nSUMMARY scan-dir files=${report.files.length} block=${block.length} advisory=${advisory.length} => ${block.length > 0 ? 'FAIL' : 'ok'}`)
    }
    process.exit(block.length > 0 ? 1 : 0)
  }

  let reports
  try {
    reports = opts.dirs.map((dir) => scanPackage(dir, rules))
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
    const byPattern = {}
    for (const h of advisory) byPattern[h.pattern] = (byPattern[h.pattern] ?? 0) + 1
    const advisoryBy = Object.entries(byPattern).map(([k, v]) => `${k}=${v}`).join(' ')
    console.log(`\nSUMMARY block=${block.length} advisory=${advisory.length}${advisoryBy ? ` (${advisoryBy})` : ''} strict=${opts.strict ? 1 : 0} => ${failed ? 'FAIL' : 'ok'}`)
  }
  process.exit(failed ? 1 : 0)
}

main()
