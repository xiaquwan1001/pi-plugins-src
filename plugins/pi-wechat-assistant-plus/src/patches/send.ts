// ============================================================================
// 补丁：发送节流 + 5xx 重试
// ============================================================================
//
// - 节流按「发起时刻」计算，不串行等待上一条完成：上游 outbox 的补发与直接回复
//   需要在途并存，串行会把它们互锁。
// - 只有「确定没送达」的 HTTP 5xx 才重试；`ret=-2` 交上游 outbox 补发，
//   网络超时可能已送达，都不重试。

import type { UpstreamGraph } from '../graph.js'
import type { PlusSettings } from '../settings.js'
import type { PatchResult } from '../state.js'

const PATCHED = Symbol.for('pi-wechat-assistant-plus.send')
const PAUSE_PATCHED = Symbol.for('pi-wechat-assistant-plus.send.pause')

function isApiError(error: unknown): error is { name: string; status?: number; code?: number } {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as { name?: unknown; status?: unknown }
  return candidate.name === 'ApiError' && typeof candidate.status === 'number'
}

export function isRetryableSendError(error: unknown): boolean {
  if (!isApiError(error)) return false
  if (error.code === -2 || error.code === -14) return false
  return (error.status ?? 0) >= 500
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve()
}

export function applySendPatch(graph: UpstreamGraph, settings: PlusSettings): PatchResult {
  const name = 'send: 发送节流 + 5xx 重试'
  const client = graph.mod('src/wechat/client.ts')
  const Client = client.WeixinClient
  if (typeof Client !== 'function') return { name, applied: false, reason: '上游 WeixinClient 不存在' }
  const proto = Client.prototype as any
  if (proto[PATCHED]) return { name, applied: true }

  const originals: Record<string, any> = {}
  for (const method of ['sendText', 'sendFile', 'sendImage']) {
    if (typeof proto[method] !== 'function') return { name, applied: false, reason: `上游 WeixinClient.${method} 不存在` }
    originals[method] = proto[method]
  }

  const throttleState = new WeakMap<object, { nextAt: number }>()
  /** 正在节流等待、还没进入上游 trackSend 的发送任务（供 pauseSending 等待）。 */
  const pendingThrottle = new Set<Promise<unknown>>()
  const throttle = async (self: any, task: () => Promise<unknown>): Promise<unknown> => {
    const state = throttleState.get(self) ?? { nextAt: 0 }
    throttleState.set(self, state)
    const now = Date.now()
    const wait = Math.max(0, state.nextAt - now)
    state.nextAt = Math.max(now, state.nextAt) + settings.sendIntervalMs()
    if (wait === 0) return task()
    // 节流 sleep 发生在上游 trackSend 之前；不登记的话 stopBridge→pauseSending()
    // 会漏掉它，等它醒来时 sendingEnabled 已置 false，消息直接报「桥接已停止」。
    const scheduled = sleep(wait).then(() => task())
    pendingThrottle.add(scheduled)
    try {
      return await scheduled
    } finally {
      pendingThrottle.delete(scheduled)
    }
  }

  proto.sendText = async function (this: any, userId: string, text: string, options?: unknown) {
    return throttle(this, async () => {
      const maxRetries = settings.sendMaxRetries()
      for (let attempt = 0; ; attempt++) {
        try {
          return await originals.sendText.call(this, userId, text, options)
        } catch (error) {
          if (attempt >= maxRetries || !isRetryableSendError(error)) throw error
          await sleep(3_000)
        }
      }
    })
  }
  proto.sendFile = async function (this: any, ...args: unknown[]) {
    return throttle(this, () => originals.sendFile.apply(this, args))
  }
  proto.sendImage = async function (this: any, ...args: unknown[]) {
    return throttle(this, () => originals.sendImage.apply(this, args))
  }
  proto[PATCHED] = true

  // 暂停前先让节流队列排空（最多 5 轮防源源不断的新发送），否则这些消息
  // 会在发送开关关闭后才发现「无法发送」，停桥瞬间丢回复。
  const originalPause = proto.pauseSending
  if (typeof originalPause === 'function' && !proto[PAUSE_PATCHED]) {
    proto.pauseSending = async function (this: any) {
      for (let round = 0; round < 5 && pendingThrottle.size > 0; round++) {
        await Promise.allSettled([...pendingThrottle])
      }
      return originalPause.call(this)
    }
    proto[PAUSE_PATCHED] = true
  }
  return { name, applied: true }
}
