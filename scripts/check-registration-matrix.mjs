#!/usr/bin/env node
/**
 * check-registration-matrix —— 「哪个包注册了什么」的机检（注册面 ↔ 台账对拍）。
 *
 * 单一真源是 `.pi/responsibility/registration.tsv`：从各 workspace 包的 `package.json`
 * （`pi.extensions` / `pi.skills` / `bin` / `exports`）与包内源码扫出注册面，和台账做**双向**差集。
 * 源码侧扫的写法（先屏蔽注释；单/双/模板字面量按状态机跳过，避免把 URL 里的 `//` 当注释）：
 *   registerTool({ name: "X" }) · registerCommand("x") · pi.on("ev")
 *   globalThis[Symbol.for("pi.X")] —— 只记**写方**（同文件里 `const/let/var <var> = Symbol.for("…")` 且该变量以
 *   `[<var>] =` 或 `[<var>] ??=` 写槽，变量名不要求含 KEY/PROVIDER）；纯读的消费方不登记
 *   动态注册 `registerCommand(<var>, …)` / `registerTool(<var>, …)` —— 按同文件的 `for (const <var> of ["a","b"])`
 *   或 `names: ["a","b"]` 表（`commands.mjs` 那种分组登记）展开；`registerTool` 再退一步认同文件的
 *   `const <var> = { name: "X" }` / `const <var> = makeTool("X")` 声明；都看不出就报 unresolved（不静默漏）
 * `bin` / `skills/` 是「清单里写着就有」的面（kind=cli / skill），与源码正则无关。
 *
 * 退出码（与 `scripts/gate-lib.sh`、`tools/verify.sh` 的三态同口径）：
 *   0  全过（只有路径漂移 = WARN，不算失败）
 *   1  有漂移：源有台账无（extra）/ 台账有源无（missing）/ 台账格式坏 / 动态注册展开不了
 *   77 诚实 SKIP：不是 monorepo 检出，或台账文件不存在，或某个 workspace 包目录缺失 —— 不假绿也不假红
 *   2  用法错误（未知参数）
 *
 * 用法：
 *   node scripts/check-registration-matrix.mjs            # = --check
 *   node scripts/check-registration-matrix.mjs --check     # 对拍；漂移细节走 stderr（带 file:line）
 *   node scripts/check-registration-matrix.mjs --write     # 按源码重生成数据行（首部 # 注释块原样保留）
 *   node scripts/check-registration-matrix.mjs --help
 *
 * 判据口径（有意不做的部分，要改先改这里）：
 *   - 键 = package + kind + name；`file:line` 的**行号不作判据**（重构换行不该红），只做人工定位。
 *   - 跨包 API 面（`exports["./handoff-api"]` 这类）不进本表：它是 import 面，归 `contract-check.mjs`。
 *   - `~/.pi/agent/settings.json` 是仓外文件，本脚本**不读**（否则判据依赖本机状态）；它的事实只写在台账首部注释里。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TSV_PATH = join(REPO_ROOT, '.pi', 'responsibility', 'registration.tsv')
/** monorepo 检出判据：这两个都在才算有可比对象（DRAFT §4.5 的 77 口径）。 */
const MONOREPO_MARKERS = ['registry.tsv', 'pi-agent-handoff']

/** 列顺序固定；column 名里的 `file:line` 是第六列的身份（台账里写成 `路径:行`）。 */
const COLUMNS = ['package', 'entry', 'kind', 'name', 'file:line', 'status']
const KINDS = ['tool', 'command', 'event', 'provider', 'skill', 'cli', 'none']
const STATUSES = ['ok', 'no-surface']

const SRC_EXT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/
/** 不参与「源码扫注册面」的目录：用例、文档、产物；bin/skills 另有清单来源，也跳过。 */
const SKIP_DIRS = new Set([
  'node_modules', 'test', 'tests', '__tests__', 'dist', 'build', 'coverage',
  'archive', '.git', 'docs', 'bin', 'skills', 'systemd',
])

const HEADER = `# 注册面台账（单一真源）—— 「谁注册了什么」由这张表说了算，不由注释和 DRAFT 说了算。
# 列（TAB 分隔，顺序固定）：package <TAB> entry <TAB> kind <TAB> name <TAB> file:line <TAB> status
#   package   workspace 目录名（根 package.json 的 workspaces 全集；每个包至少一行）
#   entry     这行挂在哪个入口声明上：pi.extensions:<值> / pi.skills:<值> / bin:<bin 名> / exports["."]:<值>
#   kind      tool | command | event | provider | skill | cli | none
#   name      注册名（tool/command/event 用注册名，command 含别名；skill 用 SKILL.md 的 name；
#             cli 用 bin 名；provider 用 Symbol.for 的键；none 用 -）
#   file:line 源码/清单里的位置（repo 相对路径）。行号只做人工定位，不参与判据。
#   status    ok | no-surface（包存在但源码里没有任何注册面：诚实记「无」，不是假绿）
# 改代码必须改这张表：scripts/check-registration-matrix.mjs --check 做双向差集，
# 源有台账无 = extra、台账有源无 = missing，两条都 exit 1；只有路径漂移只 WARN。
# 重生成：node scripts/check-registration-matrix.mjs --write（数据行全量重写，本注释块原样保留）。
# 仓外事实（不参与机检，只备忘）：本机 ~/.pi/agent/settings.json 的 packages 只登记了 13 个 workspace 包中的 9 个；
# pi-hub-status / pi-wechat-gateway / mcp-stdio-server / pi-plugin-kit 未登记（pi-hub-status 是「本机不吃这一口」，
# 见 registry.tsv:74；另三个走 systemd / MCP mcp.json / workspace 内部依赖，见 DRAFT.md §1.1）。
`

function usage() {
  return [
    '用法: node scripts/check-registration-matrix.mjs [--check|--write|--help]',
    '  --check   （默认）源码注册面 ↔ 台账双向差集；有漂移 exit 1（漂移细节走 stderr，带 file:line）',
    '  --write   按源码重生成台账数据行（首部 # 注释块原样保留）',
    '  --help    本帮助',
    '退出码: 0 全过 / 1 有漂移 / 77 前置不成立（不是 monorepo 检出、台账不存在、包目录缺失）/ 2 用法错误',
    `台账: ${relative(REPO_ROOT, TSV_PATH)}`,
  ].join('\n')
}

function parseArgs(argv) {
  const opts = { mode: 'check', help: false }
  for (const a of argv) {
    if (a === '--check') opts.mode = 'check'
    else if (a === '--write') opts.mode = 'write'
    else if (a === '-h' || a === '--help') opts.help = true
    else return { error: a }
  }
  return opts
}

const rel = (abs) => relative(REPO_ROOT, abs).split(sep).join('/')
const pathPart = (fileLine) => fileLine.replace(/:\d+$/, '')

/** 注释内容换成空格（保留换行与列位置）：注释里写 `globalThis[Symbol.for(...)]` 不算注册。 */
function maskComments(text) {
  const out = text.split('')
  let state = 'code'
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]
    const n = text[i + 1]
    if (state === 'code') {
      if (c === '/' && n === '/') { state = 'line'; out[i] = ' '; out[i + 1] = ' '; i += 1 }
      else if (c === '/' && n === '*') { state = 'block'; out[i] = ' '; out[i + 1] = ' '; i += 1 }
      else if (c === "'") state = 'single'
      else if (c === '"') state = 'double'
      else if (c === '`') state = 'template'
    } else if (state === 'line') {
      if (c === '\n') state = 'code'
      else out[i] = ' '
    } else if (state === 'block') {
      if (c === '*' && n === '/') { out[i] = ' '; out[i + 1] = ' '; i += 1; state = 'code' }
      else if (c !== '\n') out[i] = ' '
    } else if (state === 'single' || state === 'double') {
      if (c === '\\') i += 1
      else if ((state === 'single' && c === "'") || (state === 'double' && c === '"')) state = 'code'
    } else if (c === '\\') i += 1
    else if (c === '`') state = 'code'
  }
  return out.join('')
}

function lineAt(text, index) {
  let line = 1
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1
  return line
}

function collectFiles(dir, acc = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return acc
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) collectFiles(join(dir, e.name), acc)
    } else if (e.isFile() && SRC_EXT.test(e.name)) acc.push(join(dir, e.name))
  }
  return acc
}

const literalArray = (inner) =>
  inner
    .split(',')
    .map((s) => s.trim())
    .map((s) => /^["'`]([^"'`]+)["'`]$/.exec(s)?.[1])
    .filter(Boolean)

/** 动态 `registerCommand(<var>, …)` 的名字来源：**最近一个包着它的** `for (const <var> of …)` 里
 *  的字面量数组；迭代的是 `.names` 这类表就退回同文件的 `names: [...]` 表（`commands.mjs` 的分组登记）。 */
function dynamicNames(masked, varName, callIndex) {
  const loop = new RegExp(`for\\s*\\(\\s*const\\s+${varName}\\s+of\\s+(\\[[^\\]]*\\]|[^)]*)\\)`, 'g')
  let enclosing
  let m
  while ((m = loop.exec(masked)) && m.index < callIndex) enclosing = m
  if (enclosing && enclosing[1].trim().startsWith('[')) {
    const names = literalArray(enclosing[1].trim().slice(1, -1))
    if (names.length) return names
  }
  const names = []
  const table = /\bnames\s*:\s*\[([^\]]*)\]/g
  while ((m = table.exec(masked))) names.push(...literalArray(m[1]))
  return names
}

/** `registerTool(<var>, …)` 的名字来源：先走 `dynamicNames()`；再退一步看同文件里该变量**调用点之前**
 *  最近的那处声明自己给的名字（`const t = { name: "x" }` / `const t = makeTool("x")`）。
 *  两处都看不出 ⇒ 空数组，由调用方记 unresolved（不许静默漏）。 */
function toolNames(masked, varName, callIndex) {
  const fromLoop = dynamicNames(masked, varName, callIndex)
  if (fromLoop.length) return fromLoop
  const decl = new RegExp(
    `(?:const|let|var)\\s+${varName}\\s*=\\s*(?:\\{[\\s\\S]{0,400}?\\bname\\s*:\\s*["'\`]([^"'\`]+)["'\`]|[\\w$.]+\\s*\\(\\s*["'\`]([^"'\`]+)["'\`])`,
    'g',
  )
  let m
  let last
  while ((m = decl.exec(masked)) && m.index < callIndex) last = m
  return last ? [last[1] ?? last[2]] : []
}

/** 同文件内 `Symbol.for("…")` 键的写方：声明变量（任意变量名）以 `[<var>] =` 或 `[<var>] ??=` 写槽，
 *  或直接 `[Symbol.for("…")] =` / `??=`。只读消费（`[<var>]` 读、`delete`）不登记。 */
function providerWriters(masked) {
  const rows = [];
  const escape = (s) => s.replace(/[$]/g, "\\$");
  const decl = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*Symbol\.for\(\s*["'`]([^"'`]+)["'`]\s*\)/g;
  let m;
  while ((m = decl.exec(masked))) {
    const [, varName, key] = m;
    const write = new RegExp(`\\[\\s*${escape(varName)}\\s*\\]\\s*(?:\\?\\?=|=(?!=))`);
    if (write.test(masked)) rows.push({ name: key, index: m.index });
  }
  const direct = /\[\s*Symbol\.for\(\s*["'`]([^"'`]+)["'`]\s*\)\s*\]\s*(?:\?\?=|=(?!=))/g;
  while ((m = direct.exec(masked))) rows.push({ name: m[1], index: m.index });
  return rows;
}

function scanSource(dir, pkgName) {
  const rows = []
  const unresolved = []
  for (const file of collectFiles(dir)) {
    const masked = maskComments(readFileSync(file, 'utf8'))
    const at = (index) => `${rel(file)}:${lineAt(masked, index)}`
    let m

    const tool = /registerTool\(\s*\{[\s\S]{0,800}?\bname\s*:\s*["']([^"']+)["']/g
    while ((m = tool.exec(masked))) rows.push({ package: pkgName, kind: 'tool', name: m[1], file: at(m.index) })

    const toolDynamic = /registerTool\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g
    while ((m = toolDynamic.exec(masked))) {
      const names = toolNames(masked, m[1], m.index)
      if (!names.length) unresolved.push(`${at(m.index)} registerTool(${m[1]}, …)`)
      for (const name of names) rows.push({ package: pkgName, kind: 'tool', name, file: at(m.index) })
    }

    // 既不是对象字面量、也不是裸标识符的形状（`registerTool(makeTool())` / `registerTool(reg.tool)`）：
    // 解析不出来就记 unresolved，**不许**因为「不是字面量也不是变量」而静默漏（2026-12-11 复核 P2-2）。
    const toolHead = /registerTool\(/g
    while ((m = toolHead.exec(masked))) {
      const body = masked.slice(m.index + m[0].length).replace(/^\s+/, '')
      if (body.startsWith('{')) continue // 对象字面量：上面那条字面量正则负责
      if (/^[A-Za-z_$][\w$]*\s*[,)]/.test(body)) continue // 裸标识符：toolDynamic 负责
      unresolved.push(`${at(m.index)} registerTool(${body.slice(0, 40).split('\n')[0]}…)`)
    }

    const cmdLiteral = /registerCommand\(\s*["'`]([^"'`]+)["'`]/g
    while ((m = cmdLiteral.exec(masked))) rows.push({ package: pkgName, kind: 'command', name: m[1], file: at(m.index) })

    const cmdDynamic = /registerCommand\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g
    while ((m = cmdDynamic.exec(masked))) {
      const names = dynamicNames(masked, m[1], m.index)
      if (!names.length) unresolved.push(`${at(m.index)} registerCommand(${m[1]}, …)`)
      for (const name of names) rows.push({ package: pkgName, kind: 'command', name, file: at(m.index) })
    }

    const event = /\bpi\.on\(\s*["'`]([^"'`]+)["'`]/g
    while ((m = event.exec(masked))) rows.push({ package: pkgName, kind: 'event', name: m[1], file: at(m.index) })

    // provider 只认写方：同文件 `Symbol.for` 键被声明变量（任意变量名）以 `=` 或 `??=` 写入同名槽位。
    for (const hit of providerWriters(masked)) {
      rows.push({ package: pkgName, kind: 'provider', name: hit.name, file: at(hit.index) })
    }
  }
  return { rows, unresolved }
}

function skillName(file, fallback) {
  try {
    return /^name:\s*(\S+)\s*$/m.exec(readFileSync(file, 'utf8').slice(0, 2000))?.[1] ?? fallback
  } catch {
    return fallback
  }
}

/** 一个包的注册面：清单面（skills/bin）+ 源码面；一个都没有 ⇒ 一条 kind=none / status=no-surface。 */
function discoverPackage(pkgName) {
  const dir = join(REPO_ROOT, pkgName)
  const manifestPath = join(dir, 'package.json')
  const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const extension = pkg.pi?.extensions?.[0]
  const mainExport = typeof pkg.exports?.['.'] === 'string' ? pkg.exports['.'] : undefined
  const entry = extension ? `pi.extensions:${extension}` : mainExport ? `exports["."]:${mainExport}` : 'package.json'
  const own = []

  for (const skillsDecl of pkg.pi?.skills ?? []) {
    const skillsDir = resolve(dir, skillsDecl)
    for (const sub of existsSync(skillsDir) ? readdirSync(skillsDir, { withFileTypes: true }) : []) {
      const skillFile = join(skillsDir, sub.name, 'SKILL.md')
      if (!sub.isDirectory() || !existsSync(skillFile)) continue
      own.push({ package: pkgName, kind: 'skill', name: skillName(skillFile, sub.name), file: `${rel(skillFile)}:1`, entry: `pi.skills:${skillsDecl}` })
    }
  }

  for (const [binName, target] of Object.entries(pkg.bin ?? {})) {
    own.push({ package: pkgName, kind: 'cli', name: binName, file: `${rel(resolve(dir, target))}:1`, entry: `bin:${binName}` })
  }

  const scanned = scanSource(dir, pkgName)
  for (const row of scanned.rows) own.push({ ...row, entry })

  if (own.length === 0) {
    const mainFile = mainExport ? resolve(dir, mainExport) : extension ? resolve(dir, extension) : manifestPath
    own.push({ package: pkgName, kind: 'none', name: '-', file: `${rel(mainFile)}:1`, entry })
  }
  return { rows: own, unresolved: scanned.unresolved }
}

const keyOf = (row) => `${row.package}\t${row.kind}\t${row.name}`

/** 全仓注册面（按包序；同键重复只留第一处，重复数单独报）。 */
function discover(packages) {
  const rows = []
  const unresolved = []
  const missingDirs = []
  let duplicateKeys = 0
  for (const pkgName of packages) {
    if (!existsSync(join(REPO_ROOT, pkgName, 'package.json'))) {
      missingDirs.push(pkgName)
      continue
    }
    const found = discoverPackage(pkgName)
    unresolved.push(...found.unresolved)
    const seen = new Set()
    for (const row of found.rows) {
      const k = keyOf(row)
      if (seen.has(k)) { duplicateKeys += 1; continue }
      seen.add(k)
      rows.push(row)
    }
  }
  return { rows, unresolved, missingDirs, duplicateKeys }
}

/** 台账：首部 `#` 注释块（含块内空行）原样保留，其余是数据行。 */
function readTsv(text) {
  const header = []
  const rows = []
  const errors = []
  let seenData = false
  text.split('\n').forEach((line, i) => {
    if (!line.trim() || line.startsWith('#')) {
      if (!seenData) header.push(line)
      return
    }
    seenData = true
    const cells = line.replace(/\r$/, '').split('\t')
    if (cells.length !== COLUMNS.length) {
      errors.push(`${rel(TSV_PATH)}:${i + 1} 列数 ${cells.length} ≠ ${COLUMNS.length}（${COLUMNS.join('/')}）`)
      return
    }
    const [packageName, entry, kind, name, file, status] = cells
    rows.push({ package: packageName, entry, kind, name, file, status, line: i + 1 })
  })
  return { header, rows, errors }
}

function sortRows(rows, packages) {
  const pkgOrder = new Map(packages.map((p, i) => [p, i]))
  return [...rows].sort((a, b) => {
    const byPkg = (pkgOrder.get(a.package) ?? 1e6) - (pkgOrder.get(b.package) ?? 1e6)
    if (byPkg !== 0) return byPkg
    const byKind = KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind)
    if (byKind !== 0) return byKind
    return a.name.localeCompare(b.name)
  })
}

function fail(lines, msg) {
  lines.push(msg)
}

function main(argv) {
  const opts = parseArgs(argv)
  if (opts.error) {
    process.stderr.write(`未知参数: ${opts.error}\n${usage()}\n`)
    return 2
  }
  if (opts.help) {
    process.stdout.write(`${usage()}\n`)
    return 0
  }

  const rootPkgPath = join(REPO_ROOT, 'package.json')
  const rootPkg = existsSync(rootPkgPath) ? JSON.parse(readFileSync(rootPkgPath, 'utf8')) : {}
  const packages = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : []
  const notMonorepo = MONOREPO_MARKERS.filter((m) => !existsSync(join(REPO_ROOT, m)))

  if (notMonorepo.length || packages.length === 0) {
    process.stdout.write(`SKIP registration-matrix 不是 monorepo 检出（缺 ${notMonorepo.join(', ') || 'workspaces'}）\n`)
    return 77
  }

  const src = discover(packages)
  if (src.missingDirs.length) {
    process.stdout.write(`SKIP registration-matrix workspace 包目录缺失：${src.missingDirs.join(', ')}\n`)
    return 77
  }

  if (opts.mode === 'write') {
    const header = existsSync(TSV_PATH) ? readTsv(readFileSync(TSV_PATH, 'utf8')).header : HEADER.split('\n')
    const body = sortRows(src.rows, packages).map((r) =>
      [r.package, r.entry, r.kind, r.name, r.file, r.kind === 'none' ? 'no-surface' : 'ok'].join('\t'))
    writeFileSync(TSV_PATH, `${header.join('\n')}\n${body.join('\n')}\n`)
    process.stdout.write(`WROTE ${rel(TSV_PATH)} rows=${body.length} packages=${packages.length}\n`)
    return 0
  }

  if (!existsSync(TSV_PATH)) {
    process.stdout.write(`SKIP registration-matrix 台账不存在：${rel(TSV_PATH)}（先跑 --write）\n`)
    return 77
  }

  const tsv = readTsv(readFileSync(TSV_PATH, 'utf8'))
  const problems = []
  for (const e of tsv.errors) fail(problems, `FAIL tsv-format ${e}`)

  const srcByKey = new Map(src.rows.map((r) => [keyOf(r), r]))
  const tsvByKey = new Map(tsv.rows.map((r) => [keyOf(r), r]))

  for (const row of src.rows) {
    if (!tsvByKey.has(keyOf(row))) {
      fail(problems, `FAIL extra   ${row.package} ${row.kind} ${row.name} @ ${row.file}（源码里有，台账没有）`)
    }
  }
  const warns = []
  for (const row of tsv.rows) {
    const where = `${rel(TSV_PATH)}:${row.line}`
    if (!KINDS.includes(row.kind)) fail(problems, `FAIL kind    ${row.package} ${row.kind} ${row.name} @ ${where}（未知 kind）`)
    if (!STATUSES.includes(row.status)) fail(problems, `FAIL status  ${row.package} ${row.kind} ${row.name} @ ${where}（status=${row.status} 不在 ${STATUSES.join('|')}）`)
    const found = srcByKey.get(keyOf(row))
    if (!found) {
      fail(problems, `FAIL missing ${row.package} ${row.kind} ${row.name} @ ${where}（台账有，源码里抓不到）`)
    } else if (pathPart(found.file) !== pathPart(row.file)) {
      warns.push(`WARN drift   ${row.package} ${row.kind} ${row.name} 台账 ${row.file} → 源码 ${found.file}`)
    }
  }

  if (problems.length) {
    process.stderr.write(`${problems.join('\n')}\n`)
    if (src.unresolved.length) process.stderr.write(src.unresolved.map((u) => `FAIL unresolved ${u}`).join('\n') + '\n')
    process.stdout.write(`FAIL registration-matrix drift=${problems.length} warn=${warns.length} rows=${src.rows.length} packages=${packages.length}\n`)
    return 1
  }
  if (src.unresolved.length) {
    process.stderr.write(src.unresolved.map((u) => `FAIL unresolved ${u}（动态注册展开不了，台账无法对拍）`).join('\n') + '\n')
    process.stdout.write(`FAIL registration-matrix drift=0 unresolved=${src.unresolved.length} rows=${src.rows.length}\n`)
    return 1
  }

  for (const w of warns) process.stdout.write(`${w}\n`)
  const noSurface = src.rows.filter((r) => r.kind === 'none').map((r) => r.package)
  process.stdout.write(
    `PASS registration-matrix rows=${src.rows.length} packages=${packages.length} no-surface=${noSurface.length}` +
      `${noSurface.length ? `(${noSurface.join(',')})` : ''} dup-keys=${src.duplicateKeys} warn=${warns.length}\n`,
  )
  process.stdout.write(`SUMMARY pass=1 fail=0 skip=0 rows=${src.rows.length} packages=${packages.length}\n`)
  return 0
}

process.exitCode = main(process.argv.slice(2))
