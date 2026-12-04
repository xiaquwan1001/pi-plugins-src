// ============================================================================
// 测试：补丁层本身（纯函数 + 用真实上游模块图验证补丁真的落到消费方）
// ============================================================================

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { aliasList, resolveAlias, resolveBareAlias } from '../src/aliases.js'
import { loadUpstream, type UpstreamGraph } from '../src/graph.js'
import { applyAllPatches, verifyPatches } from '../src/patches/index.js'
import { applyPollPatch, rewriteAlias, withStallTimeout } from '../src/patches/poll.js'
import { isRetryableSendError } from '../src/patches/send.js'
import { createSettings, parseSetting, saveConfig, type PlusSettings } from '../src/settings.js'
import { createState, formatHealth, type PlusState } from '../src/state.js'

let home = ''
let graph: UpstreamGraph
let settings: PlusSettings
let state: PlusState

beforeAll(() => {
  home = mkdtempSync(path.join(tmpdir(), 'wx-plus-'))
  process.env.HOME = home
  graph = loadUpstream()
  settings = createSettings(graph)
  state = createState(graph.version)
  applyAllPatches(graph, settings, state)
})

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

describe('设置解析', () => {
  it('默认值与钳制', () => {
    expect(settings.chunkLimit()).toBe(4_000)
    expect(settings.sendIntervalMs()).toBe(1_000)
    expect(settings.sendMaxRetries()).toBe(3)
    expect(settings.startupHint()).toBe(true)
    expect(settings.pollStallTimeoutMs()).toBe(70_000)
  })

  it('config 写值校验', () => {
    expect(parseSetting('chunk', '4000')).toEqual({ patch: { textChunkLimit: 4_000 } })
    expect(parseSetting('chunk', '5000')).toMatchObject({ error: expect.stringContaining('200–4000') })
    expect(parseSetting('send-interval', '0')).toEqual({ patch: { sendIntervalMs: 0 } })
    expect(parseSetting('send-retries', '11')).toMatchObject({ error: expect.any(String) })
    expect(parseSetting('startup-hint', 'off')).toEqual({ patch: { startupHint: false } })
    expect(parseSetting('nope', '1')).toMatchObject({ error: expect.stringContaining('未知配置项') })
  })
})

describe('别名', () => {
  it('斜杠形式支持中英、大小写不敏感', () => {
    expect(resolveAlias('状态')).toBe('status')
    expect(resolveAlias('NAME')).toBe('name')
    expect(resolveAlias('new')).toBe('new')
    expect(resolveAlias('随便说两句')).toBeUndefined()
    expect(aliasList()).toContain('状态')
  })

  it('裸词只认中文，英文单词不再劫持 /new、/stop', () => {
    expect(resolveBareAlias('状态')).toBe('status')
    expect(resolveBareAlias('新建')).toBe('new')
    for (const word of ['new', 'stop', 'help', 'config', 'thinking']) {
      expect(resolveBareAlias(word)).toBeUndefined()
    }
  })

  it('整条消息改写，不影响正常对话与带参数文本', () => {
    expect(rewriteAlias({ text: '状态' })).toEqual({ text: '/status' })
    expect(rewriteAlias({ text: ' 停止 ' })).toEqual({ text: '/stop' })
    expect(rewriteAlias({ text: '帮我看看状态' })).toEqual({ text: '帮我看看状态' })
    expect(rewriteAlias({ text: '/status' })).toEqual({ text: '/status' })
    // 英文裸词原样交给 Agent，不再变成命令
    expect(rewriteAlias({ text: 'new' })).toEqual({ text: 'new' })
    expect(rewriteAlias({ text: 'stop' })).toEqual({ text: 'stop' })
  })
})

describe('发送重试判定', () => {
  it('只有确定没送达的 5xx 重试', () => {
    expect(isRetryableSendError(Object.assign(new Error('boom'), { name: 'ApiError', status: 502 }))).toBe(true)
    expect(isRetryableSendError(Object.assign(new Error('rate'), { name: 'ApiError', status: 200, code: -2 }))).toBe(false)
    expect(isRetryableSendError(Object.assign(new Error('expired'), { name: 'ApiError', status: 200, code: -14 }))).toBe(false)
    expect(isRetryableSendError(new Error('network timeout'))).toBe(false)
  })
})

describe('补丁落地（真实上游模块图）', () => {
  it('全部补丁都应用成功（上游 1.x 符号未变）', () => {
    const failed = state.patches.filter(patch => !patch.applied)
    expect(failed).toEqual([])
  })

  it('分片默认 4000：9000 字 → 3 片，且消费方走的是同一个模块对象', () => {
    const message = graph.mod('src/messaging/message.ts')
    const chunks = message.splitAndFilterMarkdown('x'.repeat(9_000))
    expect(chunks).toHaveLength(3)
    expect(Math.max(...chunks.map((chunk: string) => chunk.length))).toBeLessThanOrEqual(4_000)
    expect(verifyPatches(graph, state, settings)).toBe(true)
    // 消费方（outbox/runtime）导入的也是这个对象
    const runtime = graph.mod('src/extension/runtime.ts')
    expect(typeof runtime.BridgeRuntime).toBe('function')
  })

  it('/帮助 走别名映射并命中上游 help', async () => {
    const remote = graph.mod('src/extension/remote-commands.ts')
    const sendText = vi.fn(async () => {})
    const handled = await remote.handleRemoteCommand('/帮助', 'user_1', { sendText }, {})
    expect(handled).toBe(true)
    expect(sendText).toHaveBeenCalledWith('user_1', expect.stringContaining('微信远程命令'))
  })

  it('未知命令回提示而不是转给模型', async () => {
    const remote = graph.mod('src/extension/remote-commands.ts')
    const sendText = vi.fn(async () => {})
    expect(await remote.handleRemoteCommand('/nope', 'user_1', { sendText }, {})).toBe(true)
    expect(sendText).toHaveBeenCalledWith('user_1', expect.stringContaining('未知命令: /nope'))
  })

  it('路径类输入仍交给 Agent', async () => {
    const remote = graph.mod('src/extension/remote-commands.ts')
    const sendText = vi.fn(async () => {})
    expect(await remote.handleRemoteCommand('/usr/local/bin/readme.md', 'user_1', { sendText }, {})).toBe(false)
    expect(sendText).not.toHaveBeenCalled()
  })

  it('发送节流：两条消息按发起间隔排队，5xx 会重试', async () => {
    const client = graph.mod('src/wechat/client.ts')
    const calls: Array<{ at: number; retried: number }> = []
    let attempt = 0
    globalThis.fetch = (async () => {
      attempt++
      calls.push({ at: Date.now(), retried: attempt })
      if (attempt === 1) return new Response(JSON.stringify({ errmsg: 'gateway down' }), { status: 502 })
      return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
    }) as typeof fetch

    const wechat = await client.WeixinClient.create({ token: 'tk', baseUrl: 'https://example.invalid', accountId: 'acc', userId: 'u1' })
    const startedAt = Date.now()
    await wechat.sendText('u1', 'first')
    await wechat.sendText('u1', 'second')
    expect(attempt).toBe(3) // 首次 502 + 重试 + 第二条
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900)
  })

  it('看门狗：promise 永不 settle 时按超时拒绝，并标记 PollStallError', async () => {
    await expect(withStallTimeout(new Promise(() => {}), 30)).rejects.toMatchObject({ name: 'PollStallError' })
    await expect(withStallTimeout(Promise.resolve('ok'), 1_000)).resolves.toBe('ok')
    const controller = new AbortController()
    controller.abort()
    await expect(withStallTimeout(new Promise(() => {}), 5_000, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('环境变量优先于 config.json（README 口径）', async () => {
    await saveConfig(graph, { textChunkLimit: 2_500, sendIntervalMs: 900 })
    process.env.PI_WECHAT_TEXT_CHUNK_LIMIT = '1234'
    process.env.PI_WECHAT_SEND_INTERVAL_MS = '7'
    try {
      expect(settings.chunkLimit()).toBe(1_234)
      expect(settings.sendIntervalMs()).toBe(7)
    } finally {
      delete process.env.PI_WECHAT_TEXT_CHUNK_LIMIT
      delete process.env.PI_WECHAT_SEND_INTERVAL_MS
    }
    expect(settings.chunkLimit()).toBe(2_500)
    expect(settings.sendIntervalMs()).toBe(900)
  })

  it('verify 按有效分片上限算期望片数，config=2500 不再误报', () => {
    const warmed = createState(graph.version)
    expect(settings.chunkLimit()).toBe(2_500)
    expect(verifyPatches(graph, warmed, settings)).toBe(true)
    expect(warmed.patches.filter(patch => !patch.applied)).toEqual([])
  })

  it('停桥：pauseSending 会先等节流队列，不丢已排队的回复', async () => {
    const client = graph.mod('src/wechat/client.ts')
    let sends = 0
    globalThis.fetch = (async () => {
      sends++
      return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
    }) as typeof fetch

    const wechat = await client.WeixinClient.create({ token: 'tk', baseUrl: 'https://example.invalid', accountId: 'acc', userId: 'u1' })
    await wechat.sendText('u1', 'first')
    const second = wechat.sendText('u1', 'second') // 落在节流等待里，尚未进 trackSend
    await new Promise(resolve => setTimeout(resolve, 50))
    await wechat.pauseSending()
    await expect(second).resolves.toBeUndefined()
    expect(sends).toBe(2)
  })

  it('健康摘要', () => {
    expect(formatHealth({ lastPollOkAt: 1_000, lastPollError: null, stalls: 2, sessionExpiredRetries: 1 }, 4_000))
      .toBe('✅ 3s 前轮询成功 | 僵死中断 2 次 | -14 重试 1 次')
    expect(formatHealth({ lastPollOkAt: null, lastPollError: null, stalls: 0, sessionExpiredRetries: 0 })).toContain('尚未成功轮询')
  })

  // 放到最后：loadUpstream 会清上游 require 缓存（每次装载拿干净实例），
  // 先跑会把本文件前面共用的 graph 模块实例清掉。
  it('看门狗超时会 abort 底层请求，不再留下继续消费响应的僵尸 getUpdates', async () => {
    const local = loadUpstream()
    const clientMod = local.mod('src/wechat/client.ts')
    const signals: AbortSignal[] = []
    clientMod.WeixinClient.prototype.getUpdates = async (signal?: AbortSignal) => {
      signals.push(signal as AbortSignal)
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }, { once: true })
      })
    }
    process.env.PI_WECHAT_POLL_STALL_TIMEOUT_MS = '150'
    try {
      const settings80 = createSettings(local)
      const localState = createState(local.version)
      applyPollPatch(local, settings80, localState)
      const client = Object.create(clientMod.WeixinClient.prototype) as any
      const outer = new AbortController()
      const pending = client.getUpdates(outer.signal)
      await new Promise(resolve => setTimeout(resolve, 400))
      expect(signals.length).toBeGreaterThanOrEqual(1)
      expect(signals.some(signal => signal.aborted)).toBe(true)
      expect(localState.health.stalls).toBeGreaterThanOrEqual(1)
      outer.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      delete process.env.PI_WECHAT_POLL_STALL_TIMEOUT_MS
    }
  })
})
