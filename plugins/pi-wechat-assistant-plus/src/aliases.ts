// ============================================================================
// 中文/简写别名：裸词或 /中文 形式映射到上游命令名
// ============================================================================
//
// 两种生效面刻意分开：
//   - 斜杠形式（`/帮助`、`/help`）→ 全表匹配，用户已经显式在敲命令；
//   - 裸词（整条消息只有「状态」）→ **只认中文**。英文单词（new/stop/help…）
//     在正常聊天里太容易误触，裸发一律不当作命令，尤其 `/new`、`/stop`
//     这类破坏性命令不能靠一个英文单词触发。

export const REMOTE_ALIASES: Record<string, string> = {
  帮助: 'help', 菜单: 'help', help: 'help',
  状态: 'status', status: 'status',
  停止: 'stop', 停: 'stop', stop: 'stop',
  模型: 'model', model: 'model',
  会话: 'session', session: 'session',
  新建: 'new', 新会话: 'new', new: 'new',
  改名: 'name', 命名: 'name', name: 'name',
  配置: 'config', config: 'config',
  思考: 'thinking', thinking: 'thinking',
  压缩: 'compact', compact: 'compact',
  工具: 'tools', tools: 'tools',
}

const CJK = /[\u4e00-\u9fa5]/

/** 裸词可用的别名：只保留中文条目。 */
export const BARE_ALIASES: Record<string, string> = Object.fromEntries(
  Object.entries(REMOTE_ALIASES).filter(([alias]) => CJK.test(alias)),
)

/** 斜杠命令别名（中英皆可，大小写不敏感）。 */
export function resolveAlias(token: string): string | undefined {
  const trimmed = token.trim()
  return REMOTE_ALIASES[trimmed] ?? REMOTE_ALIASES[trimmed.toLowerCase()]
}

/** 裸消息别名：只认中文，避免英文单词误触 /new、/stop。 */
export function resolveBareAlias(token: string): string | undefined {
  const trimmed = token.trim()
  return BARE_ALIASES[trimmed] ?? BARE_ALIASES[trimmed.toLowerCase()]
}

export function aliasList(): string {
  return ['帮助', '状态', '停止', '模型', '会话', '新建', '改名', '配置', '压缩'].join(' / ')
}
