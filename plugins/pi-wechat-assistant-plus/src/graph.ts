// ============================================================================
// 上游模块图：用同一个 jiti 实例加载 pi-wechat-assistant 的源码
// ============================================================================
//
// 为什么必须自己建 jiti 图：pi 的扩展加载器用 `moduleCache: false` 且每个扩展
// 一个 loader，两个扩展之间没有共享模块实例。因此「另一个扩展直接改上游内部」
// 是做不到的；可行做法是本包把上游当依赖，在自己的图里加载、打补丁，再把上游
// 的 extension factory 交给 pi。上游版本升级（npm 自动更新）后补丁按符号探测
// 重新套用，探测不到就降级为「跑原版」并给出告警，不会把桥接搞挂。

import { createRequire } from 'node:module'

// 本文件会被 jiti 转成 CJS 执行：默认导入（`import path from` / `import { createJiti }`）
// 在不同 interop 设置下可能拿到 undefined，所以统一走 require。
const require = createRequire(import.meta.url)
const path = require('node:path') as typeof import('node:path')
const fs = require('node:fs') as typeof import('node:fs')
const os = require('node:os') as typeof import('node:os')
const { createJiti } = require('jiti') as typeof import('jiti')

/** 上游模块的同步 require 句柄：拿到的是缓存里的真实 exports 对象，改它才生效。 */
export type ModuleHandle = Record<string, any>

export interface UpstreamGraph {
  root: string
  version: string
  entry: ModuleHandle
  /** 按包内相对路径取模块（如 'wechat/client.ts'）。 */
  mod(relative: string): ModuleHandle
}

/**
 * 上游 send-tools.ts 会 `import { Type } from '@sinclair/typebox'`。这个包在我们这里
 * 不是直接依赖（必须和 pi 宿主用**同一个**实例，否则 schema 类型判断会跨实例失真），
 * 所以按「本包所在 npm 树 → pi 安装目录 → PI_MANAGED_INSTALL_ROOT」依次探测。
 */
function resolveTypebox(): string | undefined {
  const probes: Array<() => string> = [
    () => require.resolve('typebox'),
    () => require.resolve('@sinclair/typebox'),
    () => createRequire(process.argv[1] ?? path.join(process.cwd(), 'index.js')).resolve('typebox'),
    () => {
      const host = require.resolve('@earendil-works/pi-coding-agent')
      return createRequire(host).resolve('typebox')
    },
  ]
  for (const probe of probes) {
    try {
      const resolved = probe()
      if (resolved) return resolved
    } catch { /* 换下一个 */ }
  }
  return typeboxFromInstallRoots()
}

/** pi 托管安装：<installRoot>/releases/<ver>/node_modules/typebox/build/index.mjs */
function typeboxFromInstallRoots(): string | undefined {
  const roots: string[] = []
  if (process.env.PI_MANAGED_INSTALL_ROOT) roots.push(process.env.PI_MANAGED_INSTALL_ROOT)
  roots.push(path.join(os.homedir(), '.pi', 'agent', 'install'))
  const versions = (releases: string): string[] => {
    try {
      return fs.readdirSync(releases).sort().reverse()
    } catch {
      return []
    }
  }
  for (const root of roots) {
    for (const version of versions(path.join(root, 'releases'))) {
      const candidate = path.join(root, 'releases', version, 'node_modules', 'typebox', 'build', 'index.mjs')
      if (fs.existsSync(candidate)) return candidate
    }
  }
  return undefined
}

function typeboxAlias(): Record<string, string> {
  const resolved = resolveTypebox()
  return resolved ? { '@sinclair/typebox': resolved, typebox: resolved } : {}
}

function upstreamRoot(): string {
  const entry = require.resolve('pi-wechat-assistant')
  return path.dirname(entry)
}

/**
 * 清掉 Node require 缓存里的上游模块。
 *
 * jiti 的 moduleCache 实际落在 Node 的 require.cache（进程级共享），所以同进程内
 * 第二次装载（如 /reload）会拿到上一轮已打补丁的模块实例：PATCHED 守卫跳过重打，
 * 新 state（健康台账）永远收不到数据。这里在装载前把上游包目录整个清一遍：
 * 既保证本轮拿到干净实例，又保留「同一轮内 mod() 共享同一对象」这个前提
 * （补丁必须改到消费方看的同一个 exports 对象上）。
 */
function purgeUpstreamCache(root: string): void {
  const prefix = path.resolve(root) + path.sep
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(prefix)) delete require.cache[key]
  }
}

export function loadUpstream(): UpstreamGraph {
  const root = upstreamRoot()
  const pkg = require(path.join(root, 'package.json')) as { version?: string }
  purgeUpstreamCache(root)
  const jiti = createJiti(import.meta.url, {
    interopDefault: false,
    // 同一轮装载内 mod() 必须拿到同一 exports 对象（否则补丁改不到消费方）；
    // 显式钉住，不受 JITI_MODULE_CACHE 环境影响。跨轮隔离由 purgeUpstreamCache 负责。
    moduleCache: true,
    alias: typeboxAlias(),
  })

  const mod = (relative: string): ModuleHandle => jiti(path.join(root, relative))

  return {
    root,
    version: pkg.version ?? 'unknown',
    entry: mod('index.ts'),
    mod,
  }
}
