#!/usr/bin/env node
/**
 * 发布面「本机数据 / 硬编码」规则的唯一真源（single source of truth）。
 *
 * 谁在用：
 *   - `scripts/prepublish-scan.mjs`（tarball 清单扫描、公开快照整树扫描 `--scan-dir`、规则自测 `--self-test`）
 *   - `scripts/export-public-snapshot.sh`（通用化替换表 `--generalize-dir` / `--generalize-file`，与扫描同源）
 * 不要再在别处写第二套模式串（历史上 export 脚本里另有一套 grep，两套必然漂移）。
 *
 * 三类规则：
 *   CONTENT_RULES  逐行文本判据（`re` 或 `test(line)` 函数；`allow` 对**命中文本**做白名单）
 *   PATH_RULES     tarball 清单里的路径判据（路径本身就不该进包）
 *   JSON_RULES     结构性判据（package.json 的字段，行级正则表达不了）
 * 每条 block 规则都带 `sample`：最小坏样本，`--self-test` 用它证明规则确实会红（阴性控制）。
 *
 * 本文件**只允许出现通用形态**（`/home/<name>`、wxid、四段私网 IP、uuid…）与测试假名（alice 等）。
 * 本机私有字面量（真实账户名、外部私有项目仓库名、真实代理端口、旧家目录变体）放在**未跟踪**的
 * `scripts/private-patterns.local.mjs`（形状见同目录 `.example.mjs`，已进 .gitignore）：
 * 本地存在就叠加，不存在就只用通用形态。原因：`scripts/` 会进公开快照，提交真字面量等于把泄漏
 * 从旧文件搬到新文件（A3-01）。
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** 规则源自带样本（坏样本字面量），整树扫描时按自指白名单跳过；内容全是通用形态/假名，不含本机数据。 */
export const SELF_ALLOW_FILES = new Set(['scripts/private-patterns.mjs', 'scripts/private-patterns.local.example.mjs'])

// ───────────────────────────── 白名单（不是规则，是「这些形态是契约/产品布局」）─────────────

/**
 * `~/.pi/agent/<子目录>` 的合法子目录 = agentDir 的通用布局（pi 的默认根，不是本机私货）。
 * 白名单外的子路径（plans / session-history / sessions / memory / state …）是内部数据 ⇒ block。
 * 新包若新增合法子目录，必须在这里登记（否则第一次进包就会红 —— 有意如此）。
 */
export const AGENT_DIR_ALLOW = new Set([
  'mailbox',
  'uploads', // pi-mailbox 附件白名单的新契约根（`<agentDir>/uploads`，PLAN 2026-12-09 双根裁定的一半）
  'extensions',
  'bin',
  'install',
  'models.json',
  'mcp.json',
  'agent-handoff.json',
  'bash-timeout.json', // pi-bash-timeout 的用户配置文件（`<agentDir>/bash-timeout.json`，产品布局）
  'web-search.json',
  'web-search.env',
  'settings.json',
  '.env',
])

/** 通用形态判据里需要显式登记的合法值（每条都写明为什么不是本机数据）。 */
const ALLOW_SYNTHETIC_UUID = [
  /^a{8}-b{4}-c{4}-d{4}-e{12}$/i, // 明显假值 aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee
  /^01234567-89ab-cdef-0123-456789abcdef$/i, // 教科书示例 UUID
  /^fedcba98-7654-3210-fedc-ba9876543210$/i, // 教科书示例 UUID（逆序）
  // 每组都是「同一个字符重复」的占位值，例如 aaaaaaaa-1111-2222-3333-444444444444（handoff 换手用例）。
  // 真实 session id 不可能长这样；放过它不会削弱「真 UUID 必红」的判别力。
  /^([0-9a-z])\1{7}-([0-9a-z])\2{3}-([0-9a-z])\3{3}-([0-9a-z])\4{3}-([0-9a-z])\5{11}$/i,
]
const ALLOW_SYNTHETIC_PHONE = [/^1[3-9]0{9}$/] // 1x000000000，测试用假号
const ALLOW_CHAT_ADDRESS = [/@im\.(?:wechat|bot)$/i] // 微信/机器人地址形态（非邮箱、非个人标识）
const ALLOW_LOCALHOST_PORT = [/:9$/, /^127\.0\.0\.1:6768$/] // discard 端口（测试夹具）+ pi-hub 文档化的默认监听端口（产品常量，不是本机代理口）
// 测试 fixture 里合法的占位家目录（与 gate.sh 的 FIXTURE_ALLOW 同源，不是本机数据）
const ALLOW_FIXTURE_HOME = [/^\/(?:home|Users)\/(?:me|u|user|you|alice|bob|demo|example)$/]

// ───────────────────────────── 内容判据 ─────────────────────────────

const AGENT_DIR_RE = /(?:~|\$HOME|\$\{HOME\})\/\.pi\/agent(?:\/([^\s`'"()/]+))?/g

function eachMatch(re, line) {
  const rx = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
  return [...line.matchAll(rx)].map((m) => m[0])
}

/** 子段判定：去掉句末标点；`<...>` 是文档占位符（不是真目录名），按白名单处理。 */
function agentDirSegment(raw) {
  if (!raw) return ''
  const seg = raw.replace(/[.,;:!?}\])]+$/, '')
  return /^<[^>]*>$/.test(seg) ? '' : seg
}

/** G-01/G-02：agentDir 路径里出现白名单外的子段 ⇒ block（plans / session-history / 私活目录 …）。 */
function agentDirPrivate(line) {
  for (const m of line.matchAll(new RegExp(AGENT_DIR_RE.source, 'g'))) {
    const seg = agentDirSegment(m[1])
    if (seg && !AGENT_DIR_ALLOW.has(seg)) return m[0]
  }
  return null
}

/** G-04：`".pi", "agent", <dir>` 的拆分写法；dir 按 G-01 白名单判，另加 wechat 迁移组合的精确白名单。 */
function credsSplit(line) {
  const re = /(["'`])\.pi\1\s*,\s*(["'`])agent\2\s*,\s*(["'`])([^"'`\s,)]+)/g
  for (const m of line.matchAll(re)) {
    const dir = m[4]
    if (!dir || AGENT_DIR_ALLOW.has(dir)) continue // 通用布局（settings.json / mailbox …）不是凭据拆分
    if (dir === 'wechat-assistant') {
      const tail = line.slice(m.index + m[0].length)
      // 精确组合一：紧跟凭据文件名；组合二：只拼到目录（`join(home, ".pi", "agent", "wechat-assistant")`，
      // 迁移测试用它造 legacy 目录）——两者都只对公开上游插件目录成立，其它文件/其它目录名仍红。
      if (/^["'`]?\s*,\s*["'`](?:credentials|token)\.json/.test(tail) || /^["'`]?\s*\)/.test(tail)) continue
    }
    return m[0]
  }
  return null
}

/** 通用布局本身（裸 `~/.pi/agent`、白名单子目录或 `<占位符>`）⇒ advisory：是 pi 的产品布局，不是本机私货。 */
function agentDirAllowed(line) {
  for (const m of line.matchAll(new RegExp(AGENT_DIR_RE.source, 'g'))) {
    const seg = agentDirSegment(m[1])
    if (!seg || AGENT_DIR_ALLOW.has(seg)) return m[0]
  }
  return null
}

export const CONTENT_RULES = [
  { id: 'home-abs', severity: 'block', re: /\/home\/(?!<)[A-Za-z0-9._-]+/, note: '本机家目录绝对路径', allow: ALLOW_FIXTURE_HOME, sample: '/home/carol/project/src/a.ts' },
  { id: 'root', severity: 'block', re: /\/root\//, note: 'root 家目录', sample: 'cp x /root/.config/a' },
  { id: 'users-abs', severity: 'block', re: /\/Users\/(?!<)[A-Za-z0-9._-]+/, note: 'macOS 家目录绝对路径', allow: ALLOW_FIXTURE_HOME, sample: '/Users/carol/Library/Application Support/x' },
  // 只认本机 monorepo 写法（旧 `~/pi-plugins` 与 agent-extras 新布局）：公开 GitHub 地址不算隐私。
  { id: 'repo-abs', severity: 'block', re: /~\/(?:pi-plugins|agent-extras\/agent-plugins\/self\/pi-plugins)/, note: '本机 monorepo 路径', sample: '~/agent-extras/agent-plugins/self/pi-plugins/scripts/x.mjs' },
  // G-11：`~/work`、`~/worktrees`、`~/work-<repo>` 及其 $HOME 变体
  { id: 'work-path', severity: 'block', re: /(?:~|\$HOME|\$\{HOME\})\/(?:work|worktrees?|work-[A-Za-z0-9._-]+)(?:\/|\b)/, note: '本机 work 目录', sample: 'cd $HOME/work/pi-plugins && ls ~/worktrees/proj' },
  // G-10：`*-suite` 不限于 `~/` 前缀（绝对路径也拦）；`-suite` 是常见英文后缀，所以要求前面有路径分隔符
  { id: 'x-suite', severity: 'block', re: /(?:~|\$HOME|\$\{HOME\}|(?<![\w.-])\/)\S*-suite\b/, note: '外部项目目录路径', sample: 'RSYNC=/opt/foo-suite/bin/rsync' },
  // G-03：字符串拼接拼出家目录（`"/home/" + user`）
  { id: 'home-split', severity: 'block', re: /(["'`])\/home\/\1\s*[+,]/, note: '家目录字符串拼接', sample: 'const HOME_DIR = "/home/" + "alice" + "/repo"' },
  // 内部计划目录。写成字符类是为了让规则源本身不含该字面量（导出后断言全树 grep 无命中）
  { id: 'plans', severity: 'block', re: /\.pi[\/]plans[\/]/, note: '内部计划目录', sample: `see .pi${'/plans'}/x/PLAN.md` },
  { id: 'agent-dir-private', severity: 'block', test: agentDirPrivate, note: 'agentDir 下的本机私有子路径', sample: 'history at ~/.pi/agent/session-history/3f2a.jsonl' },
  // G-04：`path.join(os.homedir(), ".pi", "agent", <私有名>, …)` 这类拆分写法绕过路径级规则。
  // 白名单只放**精确组合**：agentDir 下的 `wechat-assistant` 紧跟 `credentials.json` / `token.json` ——
  // 那是已发布公开上游插件（`npm:pi-wechat-assistant-plus`）的既定迁移目录，不是本机数据（A1 NOT-A-FINDING，L0 裁定）；
  // 同一目录换别的文件名、或换成任何其它私有名（`plans`、`secret-project` …）仍然 block。
  {
    id: 'creds-split',
    severity: 'block',
    test: credsSplit,
    note: 'os.homedir() 拆分出的 agentDir 私有路径',
    sample: 'path.join(os.homedir(), ".pi", "agent", "secret-project", "token.json")',
  },
  { id: 'wxid', severity: 'block', re: /\bwxid_[A-Za-z0-9_-]{6,}/, note: 'wxid', sample: 'wxid_ak39fj2k1mzp22' },
  // G-06：私网 IP **必须四段**（三段宽松版在 package-lock 的版本号上误报 81 次）
  {
    id: 'lan-ip',
    severity: 'block',
    // 必须四段全匹配：三段式会把 package-lock 的版本号（10.7.3）当私网 IP 误报 81 次
    re: /\b(?:192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2[0-9]|3[01])(?:\.\d{1,3}){2}|10(?:\.\d{1,3}){3})\b/,
    note: '私网 IP',
    sample: 'const HOST = "192.168.1.23"',
  },
  // G-08：真实 session id / uuid（12 包 tarball 里 0 命中；快照里只有教科书假值）
  { id: 'uuid', severity: 'block', re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, note: '真实 UUID / session id', allow: ALLOW_SYNTHETIC_UUID, sample: 'ses_01JQ8ZK4X7 d41d8cd9-8f00-4b20-9a3e-1b2c3d4e5f60' },
  { id: 'token-gh', severity: 'block', re: /\bgh[po]_[A-Za-z0-9]{16,}/, note: 'GitHub token', sample: 'ghp_0123456789abcdefghij' },
  { id: 'token-npm', severity: 'block', re: /\bnpm_[A-Za-z0-9]{16,}/, note: 'npm token', sample: 'npm_0123456789abcdefghij' },
  { id: 'token-sk', severity: 'block', re: /\bsk-[A-Za-z0-9_-]{20,}/, note: 'API secret key', sample: 'sk-0123456789abcdefghijklmn' },
  { id: 'token-aws', severity: 'block', re: /\bAKIA[0-9A-Z]{16}\b/, note: 'AWS access key id', sample: 'AKIA0123456789ABCDEF' },
  { id: 'private-key', severity: 'block', re: /-----BEGIN [A-Z ]*PRIVATE KEY/, note: '私钥块', sample: '-----BEGIN OPENSSH PRIVATE KEY-----' },
  { id: 'phone', severity: 'block', re: /(?<![0-9])1[3-9][0-9]{9}(?![0-9])/, note: '硬编码手机号', allow: ALLOW_SYNTHETIC_PHONE, sample: '手机 13812345678' },
  // SSH 端点（`git@github.com:…`、`ssh://git@host/…`）不是邮箱：本地部分恰为 `git` 时整段跳过，
  // 三个定长 lookbehind 阻止引擎从 `git` 中间（`i`/`t`）起算。2026-12-13 快照扫描实测的误报。
  { id: 'email', severity: 'block', re: /(?!git@)(?<!g)(?<!gi)(?<!git)[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, note: '硬编码邮箱（SSH 的 git@host 不算）', allow: ALLOW_CHAT_ADDRESS, sample: 'mail alice@mail.example.org / git@github.com:owner/repo' },
  // G-09：`~/.cache/<私有名>` 判 block；占位符（`<x>`、单字母 `x`、`...`）不算私有名。
  // `~/.cache/pi-hub/uploads` 是 hub 已确认的**契约根**（PLAN 2026-12-09 裁定：双根之一）⇒ 显式白名单。
  {
    id: 'cache-private',
    severity: 'block',
    // 只吃路径段：此前 `(?:\/[^\s`'")]*)` 会把中文标点/中文正文一起吞进来（测试里
    // `~/.cache/pi-hub/uploads），根外仍拒绝` 因此匹配失败，契约白名单形同不存在）。
    re: /~\/\.cache\/(?!<)([A-Za-z0-9][A-Za-z0-9._-]+)(?:\/[A-Za-z0-9._-]+)*/,
    note: '~/.cache 下的本机私有目录',
    allow: [/^~\/\.cache\/pi-hub\/uploads(?:\/.*)?$/],
    sample: 'uploads at ~/.cache/private-app/uploads/a.png',
  },
  // S-04：回环端口全量（不只某个代理口）。`127.0.0.1:9` 是 discard 测试端口 ⇒ 白名单。
  { id: 'localhost-port', severity: 'block', re: /\b127\.0\.0\.1:([0-9]{2,5})\b/, note: '本机回环端口', allow: ALLOW_LOCALHOST_PORT, sample: 'http://127.0.0.1:8080/x' },
  // G-07 的通用形态：拿本机主机名做判据。真实主机名字面量在未跟踪的 local 模块里。
  { id: 'hostname-compare', severity: 'block', re: /os\.hostname\(\)\s*===?\s*["'`]/, note: '用本机主机名做判据', sample: 'if (os.hostname() === "workstation") {}' },
]

/**
 * 额外自测用例：证明白名单只放「精确组合」，没把整条规则变绿（`expect` = hit | clean）。
 * 规则自带的 `sample` 只证「坏样本必红」，这里补「允许值不红 / 允许值的邻居仍红」。
 */
export const SELF_TEST_EXTRA = [
  {
    name: 'creds-split:wechat-迁移组合(白名单)',
    line: 'path.join(os.homedir(), ".pi", "agent", "wechat-assistant", "credentials.json")',
    pattern: 'creds-split',
    expect: 'clean',
  },
  {
    name: 'creds-split:wechat-换文件名(仍红)',
    line: 'path.join(os.homedir(), ".pi", "agent", "wechat-assistant", "state.json")',
    pattern: 'creds-split',
    expect: 'hit',
  },
  {
    name: 'creds-split:wechat-仅目录(迁移测试,不红)',
    line: 'const legacyDir = join(home, ".pi", "agent", "wechat-assistant")',
    pattern: 'creds-split',
    expect: 'clean',
  },
  {
    name: 'agent-dir:通用子目录(不红)',
    line: '~/.pi/agent/mailbox/presence/x.json',
    pattern: 'agent-dir-private',
    expect: 'clean',
  },
  {
    name: 'localhost-port:产品默认端口(白名单,不红)',
    line: 'assert.equal(dflt.baseUrl, "http://127.0.0.1:6768")',
    pattern: 'localhost-port',
    expect: 'clean',
  },
  {
    name: 'localhost-port:默认端口的邻居(仍红)',
    line: 'assert.equal(t.baseUrl, "http://127.0.0.1:6769")',
    pattern: 'localhost-port',
    expect: 'hit',
  },
]

/** advisory：只打印，不失败（`--strict` 时也算失败）。 */
export const ADVISORY_RULES = [
  { id: 'agent-dir', severity: 'advisory', test: agentDirAllowed, note: 'agentDir 通用布局（非本机私货）', sample: '~/.pi/agent/mailbox/inbox' },
  // A3-03：外部项目名。L0 已把 `pi-hub` 登记为「契约性公开项」（PLAN 明确不做 A4-09），
  // 且 12 包 tarball 里有 26 处契约/边界语境 ⇒ 只能 advisory；真正的部署路径由 x-suite/work-path 拦。
  { id: 'external-project', severity: 'advisory', re: /(?<![\w/-])pi-hub(?![\w-])/, note: '外部项目名（契约性公开项 H4，L0 裁定）', sample: 'the pi-hub service' },
]

/** 路径判据（tarball 清单级）。 */
export const PATH_RULES = [
  { id: 'path-env', re: /(^|\/)\.env(\..*)?$/, note: '.env 文件', sample: 'config/.env' },
  { id: 'path-node-modules', re: /(^|\/)node_modules\//, note: 'node_modules', sample: 'node_modules/x/index.js' },
  // A4-08：`files:["src"]` 也能把 `src/foo.test.mjs` 带出去，所以同时认裸 `test/` 与 `*.test.*`
  { id: 'path-test', re: /(^|\/)test\/|\.(?:test|spec)\.[cm]?[jt]s$/, note: '测试文件', sample: 'src/glob.test.mjs' },
  { id: 'path-dot-pi', re: /^\.pi\//, note: '仓库内部 .pi/', sample: `.pi${'/plans'}/x/PLAN.md` },
]

/** 结构判据（只在 package.json 上跑）。`test(manifest)` 返回命中说明或 null。 */
export const JSON_RULES = [
  {
    id: 'publish-registry',
    file: 'package.json',
    note: '非 npmjs 的发布 registry',
    test(manifest) {
      const registry = manifest?.publishConfig?.registry
      if (!registry) return null
      let host = ''
      try {
        host = new URL(registry).hostname
      } catch {
        return `publishConfig.registry 不可解析：${registry}`
      }
      if (host === 'registry.npmjs.org' || host === 'registry.yarnpkg.com') return null
      return `publishConfig.registry 指向非公共 registry：${registry}`
    },
    sample: { publishConfig: { registry: 'http://192.168.1.5:4873' } },
  },
]

// ───────────────────────────── 通用化替换表（export 用）─────────────────────────────

/**
 * 把本机引用改写成通用占位符。顺序有讲究：长前缀 / 具体形态先替换，再落到通用家目录。
 * 只放**通用形态**（真实账户名靠 `/home/<name>` 这类通配覆盖），本机私有变体在 local 模块叠加。
 */
export const GENERALIZE = [
  { re: /\/home\/[A-Za-z0-9._-]+\/pi-plugins\//g, to: './' },
  { re: /~\/pi-plugins\//g, to: './' },
  { re: /\/home\/[A-Za-z0-9._-]+\/agent-extras\/agent-plugins\/self\/pi-plugins\//g, to: './' },
  { re: /~\/agent-extras\/agent-plugins\/self\/pi-plugins\//g, to: './' },
  { re: /\.\.\/\.\.\/pi-plugins\//g, to: './' },
  { re: /--home-[A-Za-z0-9._-]+-pi-plugins--/g, to: '--<home>-pi-plugins--' },
  { re: /(?:~|\$HOME|\$\{HOME\})\/[A-Za-z0-9._-]+-suite(?:\/pi-hub)?/g, to: 'the hub project' },
  { re: /\/home\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+-suite(?:\/pi-hub)?/g, to: 'the hub project' },
  { re: /(?:~|\$HOME|\$\{HOME\})\/work(?:trees?|-)?[A-Za-z0-9._-]+(?:\/[^\s`'")]*)?/g, to: '<work checkout>' },
  { re: /~\/\.cache\/[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[^\s`'")]*)?/g, to: '<cache dir>' },
  { re: /~\/\.pi\/agent\/?/g, to: '<agent dir>/' },
  // 测试夹具的占位家目录（`/home/u`、`/home/me` …）必须原样保留：`agentDir({ HOME: "/home/u" })`
  // 这类断言两侧是同一个字面量，改一侧就会让快照里的测试假红（2026-12-09 快照 CI 实测）。
  { re: /\/home\/(?!(?:me|u|user|you|alice|bob|demo|example)\b)[A-Za-z0-9._-]+\//g, to: '<home>/' },
  { re: /\/Users\/(?!(?:me|u|user|you|alice|bob|demo|example)\b)[A-Za-z0-9._-]+\//g, to: '<home>/' },
]

// ───────────────────────────── 规则装载（叠加未跟踪的本机字面量）─────────────────────

const LOCAL_FILE = join(HERE, 'private-patterns.local.mjs')

/**
 * 返回 { contentRules, advisoryRules, pathRules, jsonRules, generalize, localLoaded }。
 * local 模块（存在才加载）可 `rules`（追加规则）、`allow`（按 id 追加白名单）、`generalize`（追加替换）。
 */
export async function loadRules({ local = true } = {}) {
  const contentRules = CONTENT_RULES.map(cloneRule)
  const advisoryRules = ADVISORY_RULES.map(cloneRule)
  const generalize = [...GENERALIZE]
  let localLoaded = false
  if (local && existsSync(LOCAL_FILE)) {
    const mod = await import(pathToFileURL(LOCAL_FILE).href)
    const extra = mod.default ?? {}
    for (const rule of extra.rules ?? []) {
      const target = rule.severity === 'advisory' ? advisoryRules : contentRules
      target.push(cloneRule(rule))
    }
    for (const [id, patterns] of Object.entries(extra.allow ?? {})) {
      for (const rule of [...contentRules, ...advisoryRules]) {
        if (rule.id === id) rule.allow = [...(rule.allow ?? []), ...patterns]
      }
    }
    generalize.push(...(extra.generalize ?? []))
    localLoaded = true
  }
  return { contentRules, advisoryRules, pathRules: PATH_RULES, jsonRules: JSON_RULES, generalize, localLoaded }
}

function cloneRule(rule) {
  return {
    ...rule,
    re: rule.re ? new RegExp(rule.re.source, rule.re.flags) : undefined,
    allow: rule.allow ? [...rule.allow] : undefined,
  }
}

// ───────────────────────────── 判据执行（扫描器共用）─────────────────────────────

/**
 * 一行文本的全部命中：[{ tier, pattern, note }]（每规则每行最多 1 条，避免噪声）。
 * `licenseLine` 为真时，`Copyright (c) 20XX Qianhui Xu` 这种精确署名行先放行（LICENSE 白名单收窄后的形态）。
 */
export function lineHits(line, rules, { licenseLine = false } = {}) {
  if (licenseLine && /^Copyright \(c\) 20\d\d Qianhui Xu$/.test(line.trim())) return []
  const hits = []
  for (const rule of rules) {
    // allow 对命中文本测试；命中常带句末标点（`]`、`.`），先去掉再判，避免「合法值 + 标点」被误红
    const allowed = (text) => (rule.allow ?? []).some((a) => a.test(text) || a.test(text.replace(/[.,;:!?)\]}]+$/, '')))
    const matched = typeof rule.test === 'function' ? rule.test(line) : eachMatch(rule.re, line).find((t) => !allowed(t))
    if (!matched) continue
    hits.push({ tier: rule.severity, pattern: rule.id, note: rule.note })
  }
  return hits
}

/** package.json 结构判据：返回 [{ tier:'block', pattern, note, message }]。 */
export function jsonHits(relPath, text) {
  const hits = []
  for (const rule of JSON_RULES) {
    if (basename(relPath) !== rule.file) continue
    let manifest
    try {
      manifest = JSON.parse(text)
    } catch {
      continue
    }
    const message = rule.test(manifest)
    if (message) hits.push({ tier: 'block', pattern: rule.id, note: rule.note, message })
  }
  return hits
}

/** 文本通用化：按表替换，返回新字符串。 */
export function generalizeText(text, table) {
  let out = text
  for (const { re, to } of table) out = out.replace(re, to)
  return out
}

// ───────────────────────────── CLI（export 脚本用）─────────────────────────────

const BINARY_EXT = /\.(?:png|jpe?g|gif|ico|webp|bmp|woff2?|ttf|otf|zip|gz|tgz|pdf|mp4|webm|so|node|wasm)$/i

function isText(buf) {
  return buf.length > 0 && !buf.subarray(0, 8192).includes(0)
}

export function walk(dir, rel = '', out = []) {
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.name === '.git') continue
    if (entry.isDirectory()) walk(dir, next, out)
    else if (entry.isFile()) out.push(next)
  }
  return out
}

async function cli(argv) {
  const { generalize } = await loadRules()
  const arg = (name) => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
  }
  if (argv.includes('--generalize-dir')) {
    const dir = resolve(arg('--generalize-dir') ?? '')
    if (!existsSync(dir)) throw new Error(`目录不存在：${dir}`)
    for (const rel of walk(dir)) {
      if (SELF_ALLOW_FILES.has(rel) || rel === 'scripts/private-patterns.local.mjs') continue
      if (BINARY_EXT.test(rel)) continue
      const abs = join(dir, rel)
      const buf = readFileSync(abs)
      if (!isText(buf)) continue
      const text = buf.toString('utf8')
      const next = generalizeText(text, generalize)
      if (next !== text) writeFileSync(abs, next)
    }
    return 0
  }
  if (argv.includes('--generalize-file')) {
    const input = arg('--generalize-file')
    if (!input) throw new Error('--generalize-file 需要参数')
    const text = readFileSync(input, 'utf8')
    const next = generalizeText(text, generalize)
    const out = arg('--out')
    if (out) writeFileSync(out, next)
    else process.stdout.write(next)
    return 0
  }
  process.stderr.write(
    '用法: node scripts/private-patterns.mjs --generalize-dir <目录> | --generalize-file <文件> [--out <文件>]\n',
  )
  return 2
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(await cli(process.argv.slice(2)))
  } catch (err) {
    process.stderr.write(`private-patterns: ${err.message}\n`)
    process.exit(2)
  }
}
