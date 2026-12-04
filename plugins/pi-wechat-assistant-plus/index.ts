// ============================================================================
// pi-wechat-assistant-plus — 增强层入口
// ============================================================================
//
// 装载顺序刻意在模块作用域完成（同步）：
//   1. 用自己的 jiti 图加载 npm 依赖里的 pi-wechat-assistant；
//   2. 在上游模块对象上套补丁（分片/发送/轮询/远程命令/上线提示）；
//   3. 把上游的 extension factory 原样交给 pi，再补一个 /wechat-plus 命令。
//
// 这样上游包照常由 npm 自动更新；补丁按符号探测，某个符号在上游改名后只是
// 该补丁不生效（/wechat-plus status 会标出来），桥接仍然正常工作。加载上游本身
// 失败时也不会把 pi 拖崩：只注册一个报错的 /wechat-plus。

import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent'
import { aliasList } from './src/aliases.js'
import { loadUpstream, type UpstreamGraph } from './src/graph.js'
import { applyAllPatches, verifyPatches } from './src/patches/index.js'
import { createSettings, loadConfig, parseSetting, saveConfig, type PlusConfig, type PlusSettings } from './src/settings.js'
import { createState, formatHealth, formatPatches, type PlusState } from './src/state.js'

interface Loaded {
  graph: UpstreamGraph | null
  state: PlusState | null
  settings: PlusSettings | null
  error: string | null
}

function load(): Loaded {
  try {
    const graph = loadUpstream()
    const state = createState(graph.version)
    const settings = createSettings(graph)
    applyAllPatches(graph, settings, state)
    verifyPatches(graph, state, settings)
    return { graph, state, settings, error: null }
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    return { graph: null, state: null, settings: null, error: message }
  }
}

const loaded = load()

const upstreamFactory: unknown = loaded.graph
  ? ((loaded.graph.entry as Record<string, unknown>).default ?? loaded.graph.entry)
  : undefined

function describeSettings(graph: UpstreamGraph, settings: PlusSettings, config: PlusConfig): string {
  return [
    `文本分片上限: ${settings.chunkLimit()} 字符${config.textChunkLimit === undefined ? '（默认）' : ''}`,
    `发送间隔: ${settings.sendIntervalMs()}ms | 5xx 重试: ${settings.sendMaxRetries()} 次`,
    `上线提示: ${settings.startupHint() ? '开启' : '关闭'}`,
    `看门狗: ${Math.round(settings.pollStallTimeoutMs() / 1000)}s 无响应即中断重发`,
  ].join('\n')
}

/** 状态文本必须在装载时读盘：同步 cache 在 session_start 之前是空的，会显示默认值。 */
async function statusText(): Promise<string> {
  if (!loaded.graph || !loaded.state || !loaded.settings || typeof upstreamFactory !== 'function') {
    return [
      `pi-wechat-assistant-plus｜❌ 上游不可用${loaded.graph ? `（${loaded.graph.version}）` : ''}`,
      '',
      loaded.error ?? '上游 pi-wechat-assistant 没有导出 extension factory',
      '',
      '常见原因：依赖未安装（npm:pi-wechat-assistant）或 pi 宿主目录里找不到 typebox。',
      '可先执行 `pi install npm:pi-wechat-assistant-plus` 重装。',
    ].join('\n')
  }
  const config = await loadConfig(loaded.graph)
  return [
    `pi-wechat-assistant-plus｜上游 pi-wechat-assistant@${loaded.graph.version}`,
    '',
    '补丁:',
    formatPatches(loaded.state.patches),
    '',
    '设置:',
    describeSettings(loaded.graph, loaded.settings, config),
    '',
    `连接健康: ${formatHealth(loaded.state.health)}`,
    '',
    `中文别名: ${aliasList()}（可直接发，无需斜杠；英文需带 /）`,
  ].join('\n')
}

async function configure(args: string, ctx: ExtensionCommandContext): Promise<void> {
  if (!loaded.graph || !loaded.settings) {
    ctx.ui.notify(`上游未加载，无法修改设置：${loaded.error ?? '未知错误'}`, 'error')
    return
  }
  const [key, value] = args.trim().split(/\s+/)
  const parsed = parseSetting(key ?? '', value)
  if ('error' in parsed) {
    ctx.ui.notify(parsed.error, 'error')
    return
  }
  try {
    const config = await saveConfig(loaded.graph, parsed.patch)
    ctx.ui.notify(`已保存: ${key} = ${value}\n${describeSettings(loaded.graph, loaded.settings, config)}`, 'info')
  } catch (error) {
    ctx.ui.notify(`保存失败: ${error instanceof Error ? error.message : String(error)}`, 'error')
  }
}

async function showConfig(ctx: ExtensionCommandContext): Promise<void> {
  if (!loaded.graph) {
    ctx.ui.notify(`上游未加载：${loaded.error ?? '未知错误'}`, 'error')
    return
  }
  try {
    const config = await loadConfig(loaded.graph)
    ctx.ui.notify(`config.json 中的增强层字段:\n${JSON.stringify(config, null, 2)}`, 'info')
  } catch (error) {
    ctx.ui.notify(`读取 config.json 失败: ${error instanceof Error ? error.message : String(error)}`, 'error')
  }
}

function registerPlusCommand(pi: ExtensionAPI): void {
  pi.registerCommand('wechat-plus', {
    description: '微信增强层：status | config <chunk|send-interval|send-retries|startup-hint> <值> | show',
    getArgumentCompletions: (prefix: string) => {
      const subs = ['status', 'config', 'show']
      const keys = ['chunk', 'send-interval', 'send-retries', 'startup-hint']
      const tokens = prefix.trimStart().split(/\s+/)
      // 带尾空格（`config `）时给键名候选；旧实现这里直接返回 null。
      if (tokens[0] === 'config') {
        const hit = keys.filter(item => item.startsWith(tokens[1] ?? ''))
        return hit.length ? hit.map(value => ({ value: `config ${value} `, label: value })) : null
      }
      if (tokens.length === 1) {
        const hit = subs.filter(item => item.startsWith(tokens[0] ?? ''))
        return hit.length ? hit.map(value => ({ value, label: value })) : null
      }
      return null
    },
    handler: async (args, ctx) => {
      const [sub, ...rest] = args.trim().split(/\s+/)
      switch (sub) {
        case undefined:
        case '':
        case 'status': {
          const text = await statusText()
          ctx.ui.notify(text, text.includes('❌') ? 'error' : 'info')
          return
        }
        case 'config':
          await configure(rest.join(' '), ctx)
          return
        case 'show':
          await showConfig(ctx)
          return
        default:
          ctx.ui.notify(`用法: /wechat-plus status | config <键> <值> | show\n${await statusText()}`, 'warning')
      }
    },
  })
}

function warnIfDegraded(pi: ExtensionAPI): void {
  if (!loaded.graph || typeof upstreamFactory !== 'function') {
    pi.on('session_start', async (_event, ctx) => {
      ctx.ui.notify(`pi-wechat-assistant-plus: 上游不可用（微信桥接不可用）\n${loaded.error ?? ''}\n详见 /wechat-plus status`, 'error')
    })
    return
  }
  const failed = (loaded.state?.patches ?? []).filter(patch => !patch.applied)
  if (failed.length === 0) return
  pi.on('session_start', async (_event, ctx) => {
    ctx.ui.notify(
      `pi-wechat-assistant-plus: ${failed.length} 个补丁未生效（上游可能改过符号），桥接仍按原版运行。\n`
      + failed.map(patch => `· ${patch.name}: ${patch.reason ?? '未知原因'}`).join('\n')
      + '\n详见 /wechat-plus status',
      'warning',
    )
  })
}

export default function wechatAssistantPlus(pi: ExtensionAPI): void {
  if (typeof upstreamFactory === 'function') {
    ;(upstreamFactory as (api: ExtensionAPI) => void)(pi)
  } else if (loaded.error === null) {
    loaded.error = '上游 pi-wechat-assistant 没有导出 extension factory'
  }
  registerPlusCommand(pi)
  warnIfDegraded(pi)
}
