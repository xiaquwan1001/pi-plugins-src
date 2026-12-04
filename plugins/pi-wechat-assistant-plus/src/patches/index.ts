// ============================================================================
// 补丁集合入口
// ============================================================================

import type { UpstreamGraph } from '../graph.js'
import type { PlusSettings } from '../settings.js'
import type { PlusState } from '../state.js'
import { applyChunkPatch } from './chunk.js'
import { applyPollPatch } from './poll.js'
import { applyRemotePatch, applyStartupHintPatch } from './remote.js'
import { applySendPatch } from './send.js'

export function applyAllPatches(graph: UpstreamGraph, settings: PlusSettings, state: PlusState): void {
  const results = [
    // 顺序无关，但 poll/startup 都改 WeixinClient 原型，先 send 再它们更易读
    safe('chunk', () => applyChunkPatch(graph, settings)),
    safe('send', () => applySendPatch(graph, settings)),
    safe('poll', () => applyPollPatch(graph, settings, state)),
    safe('remote', () => applyRemotePatch(graph)),
    safe('startup', () => applyStartupHintPatch(graph, settings)),
  ]
  state.patches.push(...results)
}

function safe(label: string, apply: () => { name: string; applied: boolean; reason?: string }) {
  try {
    return apply()
  } catch (error) {
    return { name: label, applied: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** 真机自检：确认关键补丁真的落到了上游消费方用的模块对象上。 */
export function verifyPatches(graph: UpstreamGraph, state: PlusState, settings: PlusSettings): boolean {
  try {
    const limit = settings.chunkLimit()
    const sample = 'x'.repeat(limit * 2 + 1)
    const message = graph.mod('src/messaging/message.ts')
    const chunks = message.splitAndFilterMarkdown(sample)
    // 按「有效配置」算期望片数，不写死 4000/3：否则 config 一改就会误报补丁失效。
    const expected = Math.ceil(sample.length / limit)
    const longest = Array.isArray(chunks) ? Math.max(...chunks.map((chunk: string) => chunk.length)) : Infinity
    const okChunk = Array.isArray(chunks) && chunks.length === expected && longest <= limit
    if (!okChunk) {
      state.patches.push({
        name: `verify: ${sample.length} 字按 ${limit} 应分成 ${expected} 片`,
        applied: false,
        reason: `实际 ${chunks?.length} 片（最长 ${longest === Infinity ? '?' : longest} 字）`,
      })
    }
    return okChunk
  } catch (error) {
    state.patches.push({ name: 'verify', applied: false, reason: error instanceof Error ? error.message : String(error) })
    return false
  }
}
