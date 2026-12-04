// ============================================================================
// 补丁台账 + 连接健康状态（给 /wechat-plus status 用）
// ============================================================================

export interface PatchResult {
  name: string
  applied: boolean
  /** 未应用时说明原因（上游符号变动 / 版本不兼容） */
  reason?: string
}

export interface PlusHealth {
  lastPollOkAt: number | null
  lastPollError: string | null
  stalls: number
  sessionExpiredRetries: number
}

export interface PlusState {
  upstreamVersion: string
  patches: PatchResult[]
  health: PlusHealth
}

export function createState(upstreamVersion: string): PlusState {
  return {
    upstreamVersion,
    patches: [],
    health: { lastPollOkAt: null, lastPollError: null, stalls: 0, sessionExpiredRetries: 0 },
  }
}

export function formatHealth(health: PlusHealth, now = Date.now()): string {
  if (health.lastPollOkAt === null) {
    return health.lastPollError ? `❌ 最近错误: ${health.lastPollError}` : '⏳ 尚未成功轮询'
  }
  const seconds = Math.max(0, Math.round((now - health.lastPollOkAt) / 1000))
  const parts = [`✅ ${seconds}s 前轮询成功`]
  if (health.stalls > 0) parts.push(`僵死中断 ${health.stalls} 次`)
  if (health.sessionExpiredRetries > 0) parts.push(`-14 重试 ${health.sessionExpiredRetries} 次`)
  if (health.lastPollError) parts.push(`最近错误: ${health.lastPollError}`)
  return parts.join(' | ')
}

export function formatPatches(patches: PatchResult[]): string {
  if (patches.length === 0) return '（未执行）'
  return patches
    .map(patch => `${patch.applied ? '✅' : '⚠️'} ${patch.name}${patch.applied ? '' : `: ${patch.reason ?? '未应用'}`}`)
    .join('\n')
}
