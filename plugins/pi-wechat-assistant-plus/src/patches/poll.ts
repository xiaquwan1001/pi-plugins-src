// ============================================================================
// 补丁：长轮询看门狗 + -14 自愈 + 连接健康 + 裸中文别名改写
// ============================================================================
//
// 上游 runPoll 只有一个 `await getUpdates()`，promise 永不 settle 时会僵死，
// 收到 -14 直接停桥。这里把 getUpdates 包一层：
//   - 超过看门狗时长未返回 ⇒ 先 abort 底层请求（避免被放弃的响应继续推进
//     cursor / 已见集合导致消息静默丢失），再按 1/2/4s 退避重发；
//   - -14（SessionExpiredError）⇒ 按 30/60/120s 内部重试，用尽后原样抛回，
//     由上游照常停桥并提示重新扫码；
//   - 顺带记录连接健康，并把整条消息的裸中文别名（「状态」）改写成 /status，
//     让上游的远程命令分派能命中。

import { resolveBareAlias } from '../aliases.js'
import type { UpstreamGraph } from '../graph.js'
import { SESSION_EXPIRED_RETRY_MS, STALL_RETRY_BASE_MS } from '../settings.js'
import type { PlusSettings } from '../settings.js'
import type { PlusState, PatchResult } from '../state.js'

const PATCHED = Symbol.for('pi-wechat-assistant-plus.poll')

function abortError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortError())
    }
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 给任务套超时。`onTimeout` 在超时判定时同步调用，用来 abort 底层请求，
 * 否则被放弃的 getUpdates 仍会跑完并推进游标/已见集合，把消息变成「已读丢弃」。
 */
export function withStallTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = (): void => finish(() => reject(abortError()))
    const timer = setTimeout(() => {
      const error = new Error(`长轮询超过 ${Math.round(timeoutMs / 1000)}s 未返回`)
      error.name = 'PollStallError'
      try { onTimeout?.() } catch { /* abort 失败也要按超时处理 */ }
      finish(() => reject(error))
    }, timeoutMs)
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    task.then(value => finish(() => resolve(value)), error => finish(() => reject(error)))
  })
}

/** 把整条消息（去掉首尾空白）的裸中文别名改写成斜杠命令。 */
export function rewriteAlias<T extends { text?: string }>(message: T): T {
  const text = typeof message.text === 'string' ? message.text.trim() : ''
  if (!text || text.startsWith('/')) return message
  const mapped = resolveBareAlias(text)
  if (!mapped) return message
  return { ...message, text: `/${mapped}` }
}

export function applyPollPatch(graph: UpstreamGraph, settings: PlusSettings, state: PlusState): PatchResult {
  const name = 'poll: 长轮询看门狗 + -14 自愈 + 健康 + 别名'
  const client = graph.mod('src/wechat/client.ts')
  const Client = client.WeixinClient
  const SessionExpiredError = client.SessionExpiredError
  if (typeof Client !== 'function') return { name, applied: false, reason: '上游 WeixinClient 不存在' }
  const proto = Client.prototype as any
  if (proto[PATCHED]) return { name, applied: true }
  const original = proto.getUpdates
  if (typeof original !== 'function') return { name, applied: false, reason: '上游 WeixinClient.getUpdates 不存在' }

  const isSessionExpired = (error: unknown): boolean =>
    (typeof SessionExpiredError === 'function' && error instanceof SessionExpiredError) ||
    (error instanceof Error && error.name === 'SessionExpiredError')

  proto.getUpdates = async function (this: any, signal?: AbortSignal) {
    let expiredRetries = 0
    let stallRetries = 0
    const maxStallRetries = 3
    for (;;) {
      if (signal?.aborted) throw abortError()
      // 每次尝试一个子 controller：超时时 abort 它，让下游 fetch 立刻结束，
      // 不再有「被放弃但仍继续消费响应」的请求。
      const attempt = new AbortController()
      const onOuterAbort = (): void => attempt.abort()
      signal?.addEventListener('abort', onOuterAbort, { once: true })
      try {
        const messages = await withStallTimeout(
          original.call(this, attempt.signal),
          settings.pollStallTimeoutMs(),
          signal,
          () => attempt.abort(),
        )
        state.health.lastPollOkAt = Date.now()
        state.health.lastPollError = null
        return Array.isArray(messages) ? messages.map(rewriteAlias) : messages
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error
        if (isSessionExpired(error)) {
          state.health.lastPollError = 'SESSION_EXPIRED (errcode -14)'
          const wait = SESSION_EXPIRED_RETRY_MS[expiredRetries]
          if (wait === undefined) throw error
          expiredRetries++
          state.health.sessionExpiredRetries = expiredRetries
          await sleep(wait, signal)
          continue
        }
        const stalled = error instanceof Error && error.name === 'PollStallError'
        state.health.lastPollError = error instanceof Error ? error.message : String(error)
        if (stalled && stallRetries < maxStallRetries) {
          stallRetries++
          state.health.stalls++
          await sleep(STALL_RETRY_BASE_MS * 2 ** (stallRetries - 1), signal)
          continue
        }
        throw error
      } finally {
        signal?.removeEventListener('abort', onOuterAbort)
      }
    }
  }
  proto[PATCHED] = true
  return { name, applied: true }
}
