// ============================================================================
// 补丁：文本分片上限（默认 4000，可配）
// ============================================================================
//
// 上游 message.ts 的默认值是 800。消费方（runtime/outbox）调用时通常只传
// 一个参数，所以这里把默认值替换成增强层的有效值，再交回原函数。

import type { UpstreamGraph } from '../graph.js'
import type { PlusSettings } from '../settings.js'
import type { PatchResult } from '../state.js'

export function applyChunkPatch(graph: UpstreamGraph, settings: PlusSettings): PatchResult {
  const name = 'chunk: 文本分片上限 4000（可配）'
  const message = graph.mod('src/messaging/message.ts')
  const original = message.splitAndFilterMarkdown
  if (typeof original !== 'function') return { name, applied: false, reason: '上游 message.splitAndFilterMarkdown 不存在' }

  message.splitAndFilterMarkdown = (text: string, maxChunkSize?: number) =>
    original(text, maxChunkSize ?? settings.chunkLimit())
  return { name, applied: true }
}
