// ============================================================================
// 测试：按 pi 的装载方式加载本包入口，确认上游扩展被正常装配
// ============================================================================
//
// pi 用 jiti(moduleCache:false) 加载扩展入口并调用其 default export。
// 这里复刻这一步：入口同步加载上游、打补丁、再调上游 factory。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)

// 隔离 HOME：这些用例会写上游 config.json，绝不能碰到真实的 ~/.pi/agent。
let home = ''
beforeAll(() => {
  home = mkdtempSync(path.join(tmpdir(), 'wx-plus-entry-'))
  process.env.HOME = home
})
afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

interface FakePi {
  commands: Map<string, any>
  events: string[]
  registerCommand: (name: string, definition: any) => void
  on: (event: string, handler: any) => void
  getActiveTools: () => string[]
  getAllTools: () => Array<{ name: string }>
  setActiveTools: (tools: string[]) => void
  getThinkingLevel: () => string
  setThinkingLevel: () => void
  setModel: () => Promise<boolean>
  getSessionName: () => string | undefined
  setSessionName: () => void
  sendUserMessage: () => void
  getCommands: () => unknown[]
  registerTool: () => void
}

function fakePi(): FakePi {
  const commands = new Map<string, any>()
  const events: string[] = []
  return {
    commands,
    events,
    registerCommand: (name, definition) => { commands.set(name, definition) },
    on: (event) => { events.push(event) },
    getActiveTools: () => ['read'],
    getAllTools: () => [{ name: 'read' }],
    setActiveTools: () => {},
    getThinkingLevel: () => 'off',
    setThinkingLevel: () => {},
    setModel: async () => true,
    getSessionName: () => undefined,
    setSessionName: () => {},
    sendUserMessage: () => {},
    getCommands: () => [],
    registerTool: () => {},
  }
}

describe('扩展入口装配', () => {
  it('加载入口后同时注册上游 /wechat 与本层 /wechat-plus', async () => {
    const { createJiti } = await import('jiti')
    const jiti = createJiti(import.meta.url, { interopDefault: false })
    const entry = jiti(path.resolve('index.ts')) as Record<string, any>
    const pi = fakePi()
    entry.default(pi)

    // 上游工厂执行过：/wechat 及其参数补全都在
    expect(pi.commands.has('wechat')).toBe(true)
    expect(typeof pi.commands.get('wechat')?.getArgumentCompletions).toBe('function')
    // 本层命令
    expect(pi.commands.has('wechat-plus')).toBe(true)
    expect(typeof pi.commands.get('wechat-plus')?.getArgumentCompletions).toBe('function')
  })

  it('/wechat-plus status 汇报补丁与设置', async () => {
    const { createJiti } = await import('jiti')
    const jiti = createJiti(import.meta.url, { interopDefault: false })
    const entry = jiti(path.resolve('index.ts')) as Record<string, any>
    const pi = fakePi()
    entry.default(pi)
    const notify = vi.fn()
    await pi.commands.get('wechat-plus').handler('status', { ui: { notify }, mode: 'tui' })
    const text = notify.mock.calls[0][0] as string
    expect(text).toContain('pi-wechat-assistant-plus')
    expect(text).toContain('上游 pi-wechat-assistant@1.')
    expect(text).toContain('chunk: 文本分片上限 4000')
    expect(text).toContain('连接健康')
    expect(notify.mock.calls[0][1]).toBe('info')
  })

  it('/wechat-plus config 写入上游 config.json 的扩展字段', async () => {
    const { createJiti } = await import('jiti')
    const jiti = createJiti(import.meta.url, { interopDefault: false })
    const entry = jiti(path.resolve('index.ts')) as Record<string, any>
    const pi = fakePi()
    entry.default(pi)
    const notify = vi.fn()
    await pi.commands.get('wechat-plus').handler('config chunk 2500', { ui: { notify }, mode: 'tui' })
    expect(notify.mock.calls[0][0]).toContain('文本分片上限: 2500')
    // 非法值给出错误
    await pi.commands.get('wechat-plus').handler('config chunk 9000', { ui: { notify }, mode: 'tui' })
    expect(notify.mock.calls.at(-1)?.[1]).toBe('error')
  })

  it('status 从磁盘读配置：刚装载（同步 cache 为空）也不误报默认值', async () => {
    const { createJiti } = await import('jiti')
    const jiti = createJiti(import.meta.url, { interopDefault: false })
    // 上一条用例已把 chunk=2500 写进临时 HOME 的 config.json；新装载 cache 为空
    const entry = jiti(path.resolve('index.ts')) as Record<string, any>
    const pi = fakePi()
    entry.default(pi)
    const notify = vi.fn()
    await pi.commands.get('wechat-plus').handler('status', { ui: { notify }, mode: 'tui' })
    expect(notify.mock.calls[0][0]).toContain('文本分片上限: 2500')
    expect(notify.mock.calls[0][0]).not.toContain('（默认）')
  })

  it('补全：`config ` 带尾空格时给出键名候选', async () => {
    const { createJiti } = await import('jiti')
    const jiti = createJiti(import.meta.url, { interopDefault: false })
    const entry = jiti(path.resolve('index.ts')) as Record<string, any>
    const pi = fakePi()
    entry.default(pi)
    const complete = pi.commands.get('wechat-plus').getArgumentCompletions
    expect(complete('config ').map((item: any) => item.label)).toContain('chunk')
    expect(complete('config s').map((item: any) => item.label)).toEqual(['send-interval', 'send-retries', 'startup-hint'])
    expect(complete('').map((item: any) => item.label)).toEqual(['status', 'config', 'show'])
  })
})
