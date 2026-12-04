// ============================================================================
// 补丁：远程命令别名 + 未知命令提示 + 上线提示
// ============================================================================

import { resolveAlias } from '../aliases.js'
import type { UpstreamGraph } from '../graph.js'
import { STARTUP_HINT_TEXT } from '../settings.js'
import type { PlusSettings } from '../settings.js'
import type { PatchResult } from '../state.js'

const REMOTE_PATCHED = Symbol.for('pi-wechat-assistant-plus.remote')
const HINT_PATCHED = Symbol.for('pi-wechat-assistant-plus.hint')

/**
 * 上游只把以 `/` 开头的消息交给 handleRemoteCommand，所以这里负责：
 * 1. `/帮助` 这类「斜杠 + 中文别名」→ 规范命令；
 * 2. 看起来是命令但没有实现（`/nope`）→ 回提示，而不是静默转给模型。
 * 裸中文别名由 poll 补丁在消息入队前改写，两者配合覆盖两种写法。
 */
export function applyRemotePatch(graph: UpstreamGraph): PatchResult {
  const name = 'remote: 中文别名 + 未知命令提示'
  const remote = graph.mod('src/extension/remote-commands.ts') as Record<string | symbol, any>
  const original = remote.handleRemoteCommand
  if (typeof original !== 'function') return { name, applied: false, reason: '上游 handleRemoteCommand 不存在' }
  if (remote[REMOTE_PATCHED]) return { name, applied: true }

  remote.handleRemoteCommand = async function (text: string, userId: string, client: any, rt: unknown): Promise<boolean> {
    const trimmed = typeof text === 'string' ? text.trim() : ''
    if (trimmed.startsWith('/')) {
      const [raw = '', ...rest] = trimmed.slice(1).split(/\s+/)
      const mapped = resolveAlias(raw)
      const command = mapped ? `/${mapped}${rest.length ? ' ' + rest.join(' ') : ''}` : text
      const handled = await original(command, userId, client, rt)
      if (handled || mapped) return handled
      if (/^[A-Za-z\u4e00-\u9fa5]{1,20}$/.test(raw)) {
        try { await client.sendText(userId, `❌ 未知命令: /${raw}\n发送 /help 查看可用命令`) } catch { /* 提示失败不重要 */ }
        return true
      }
      return false
    }
    return original(text, userId, client, rt)
  }
  remote[REMOTE_PATCHED] = true
  return { name, applied: true }
}

/** 上线提示：上游 runPoll 一进来就调用 notifyStart，挂在这里最省事。 */
export function applyStartupHintPatch(graph: UpstreamGraph, settings: PlusSettings): PatchResult {
  const name = 'startup: 上线提示推送到微信'
  const client = graph.mod('src/wechat/client.ts')
  const proto = client.WeixinClient?.prototype as any
  if (!proto) return { name, applied: false, reason: '上游 WeixinClient 不存在' }
  const original = proto.notifyStart
  if (typeof original !== 'function') return { name, applied: false, reason: '上游 notifyStart 不存在' }
  if (proto[HINT_PATCHED]) return { name, applied: true }

  proto.notifyStart = async function (this: any) {
    const result = await original.call(this)
    if (settings.startupHint()) {
      try {
        await this.sendText(this.userId, STARTUP_HINT_TEXT)
      } catch { /* 提示失败不阻断启动 */ }
    }
    return result
  }
  proto[HINT_PATCHED] = true
  return { name, applied: true }
}
