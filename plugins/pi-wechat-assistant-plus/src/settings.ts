// ============================================================================
// 增强层设置：复用上游 config.json（上游会保留未知字段），带 env 覆盖
// ============================================================================
//
// 键与值刻意沿用升级前本机补丁的名字，历史 config.json 无需迁移：
//   textChunkLimit  单条文本分片上限（200–4000，默认 4000）
//   sendIntervalMs  相邻主动消息发起间隔（0–10000，默认 1000）
//   sendMaxRetries  HTTP 5xx 重试次数（0–10，默认 3）
//   startupHint     桥接上线后是否推一条含 /help 的微信提示（默认开）

import type { UpstreamGraph } from './graph.js'

export const DEFAULT_TEXT_CHUNK_LIMIT = 4_000
export const MIN_TEXT_CHUNK_LIMIT = 200
export const MAX_TEXT_CHUNK_LIMIT = 4_000
export const DEFAULT_SEND_INTERVAL_MS = 1_000
export const MAX_SEND_INTERVAL_MS = 10_000
export const DEFAULT_SEND_MAX_RETRIES = 3
export const MAX_SEND_MAX_RETRIES = 10
/** 上游 1.0.1 的长轮询超时是 40s，看门狗留 30s 余量。 */
export const DEFAULT_POLL_STALL_TIMEOUT_MS = 70_000
/** -14（会话失效）自愈退避序列；用尽后交回上游（停桥并提示重新扫码）。 */
export const SESSION_EXPIRED_RETRY_MS = [30_000, 60_000, 120_000]
/** 看门狗中断后的重发基数：1s/2s/4s 指数退避（可被 abort 打断）。 */
export const STALL_RETRY_BASE_MS = 1_000
export const STARTUP_HINT_TEXT = '✅ 微信桥接已上线，可以直接发文字 / 语音 / 图片 / 文件。\n发送 /help 查看可用命令。'

export interface PlusConfig {
  textChunkLimit?: number
  sendIntervalMs?: number
  sendMaxRetries?: number
  startupHint?: boolean
}

function numeric(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(Math.round(value), max))
}

function envNumber(name: string): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return undefined
  return numeric(raw)
}

function envFlag(name: string): boolean | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return undefined
  return !/^(0|off|false|no)$/i.test(raw)
}

export function readConfig(graph: UpstreamGraph): PlusConfig {
  try {
    return (graph.mod('src/bridge/config.ts').getConfigCache() ?? {}) as PlusConfig
  } catch {
    return {}
  }
}

export async function loadConfig(graph: UpstreamGraph): Promise<PlusConfig> {
  try {
    return (await graph.mod('src/bridge/config.ts').loadConfig()) as PlusConfig
  } catch {
    return {}
  }
}

export async function saveConfig(graph: UpstreamGraph, patch: Partial<PlusConfig>): Promise<PlusConfig> {
  const config = graph.mod('src/bridge/config.ts')
  const next = { ...(await config.loadConfig()), ...patch }
  await config.saveConfig(next)
  return next as PlusConfig
}

/** 每次取值都读缓存，保证 /wechat-plus config 改完立即生效。 */
export interface PlusSettings {
  chunkLimit(): number
  sendIntervalMs(): number
  sendMaxRetries(): number
  startupHint(): boolean
  pollStallTimeoutMs(): number
}

export function createSettings(graph: UpstreamGraph): PlusSettings {
  // 环境变量优先于 config.json（README 口径），四个键语义一致。
  const chunk = (): number => {
    const value = envNumber('PI_WECHAT_TEXT_CHUNK_LIMIT')
      ?? numeric(readConfig(graph).textChunkLimit)
      ?? DEFAULT_TEXT_CHUNK_LIMIT
    return clamp(value, MIN_TEXT_CHUNK_LIMIT, MAX_TEXT_CHUNK_LIMIT)
  }
  const interval = (): number => {
    const value = envNumber('PI_WECHAT_SEND_INTERVAL_MS')
      ?? numeric(readConfig(graph).sendIntervalMs)
      ?? DEFAULT_SEND_INTERVAL_MS
    return clamp(value, 0, MAX_SEND_INTERVAL_MS)
  }
  const retries = (): number => {
    const value = envNumber('PI_WECHAT_SEND_MAX_RETRIES')
      ?? numeric(readConfig(graph).sendMaxRetries)
      ?? DEFAULT_SEND_MAX_RETRIES
    return clamp(value, 0, MAX_SEND_MAX_RETRIES)
  }
  const hint = (): boolean =>
    envFlag('PI_WECHAT_STARTUP_HINT') ?? (readConfig(graph).startupHint !== false)
  const stall = (): number => {
    const configured = envNumber('PI_WECHAT_POLL_STALL_TIMEOUT_MS')
    return configured !== undefined && configured >= 100 ? configured : DEFAULT_POLL_STALL_TIMEOUT_MS
  }
  return { chunkLimit: chunk, sendIntervalMs: interval, sendMaxRetries: retries, startupHint: hint, pollStallTimeoutMs: stall }
}

/** /wechat-plus config 用：把字符串写成配置值，非法值返回错误文案。 */
export function parseSetting(key: string, raw: string | undefined): { patch: Partial<PlusConfig> } | { error: string } {
  if (key === 'startup-hint') {
    if (raw !== 'on' && raw !== 'off') return { error: '用法: /wechat-plus config startup-hint on|off' }
    return { patch: { startupHint: raw === 'on' } }
  }
  const parsed = numeric(raw)
  if (parsed === undefined) {
    return { error: `用法: /wechat-plus config ${key} <数字>` }
  }
  if (key === 'chunk') {
    if (parsed < MIN_TEXT_CHUNK_LIMIT || parsed > MAX_TEXT_CHUNK_LIMIT) return { error: '分片上限须为 200–4000 字符。' }
    return { patch: { textChunkLimit: Math.round(parsed) } }
  }
  if (key === 'send-interval') {
    if (parsed < 0 || parsed > MAX_SEND_INTERVAL_MS) return { error: '发送间隔须为 0–10000 毫秒。' }
    return { patch: { sendIntervalMs: Math.round(parsed) } }
  }
  if (key === 'send-retries') {
    if (parsed < 0 || parsed > MAX_SEND_MAX_RETRIES) return { error: '重试次数须为 0–10。' }
    return { patch: { sendMaxRetries: Math.round(parsed) } }
  }
  return { error: `未知配置项: ${key || '(空)'}（支持 chunk / send-interval / send-retries / startup-hint）` }
}
