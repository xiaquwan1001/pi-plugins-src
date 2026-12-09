/**
 * 纯函数层：栈式撤销的判定，不碰 pi API，便于离线单测。
 *
 * 语义：每次撤销「当前分支上最后一条 user 消息」——把该条目的 id 交给宿主的 navigateTree，
 * 由宿主把它翻译成「leaf 移到它的 parent」。被撤掉的那条仍留在会话树里作兄弟分支，
 * 靠原生 /tree 找回（本插件不做 redo）。
 */

/** pi 侧 content 的最小子集 */
export type TextContentLike = { type: string; text?: string };
export type ContentLike = string | TextContentLike[];

/** 会话分支条目的最小形态（只用到判定所需字段） */
export interface BranchEntryLike {
  type: string;
  id: string;
  parentId: string | null;
  message?: { role: string; content?: ContentLike };
}

export interface UndoFound {
  entryId: string;
  parentId: string | null;
  text: string;
}

/**
 * 只有一种步骤：把 user 条目自身的 id 当导航目标。
 * 保留 kind 判别字段是为了以后语义分叉（例如 fork 语义）时不动调用方。
 */
export type UndoStep = { kind: "navigate"; targetId: string };

/** string 原样；数组只取 type==="text" 的部分 */
export function extractText(content: ContentLike | undefined): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const part of content) {
    if (part && part.type === "text" && typeof part.text === "string") out += part.text;
  }
  return out;
}

/** 倒序扫描分支，取最后一条文本非空的 user 消息（哨兵/助手/工具结果一律跳过） */
export function findLastUserEntry(branch: readonly BranchEntryLike[]): UndoFound | null {
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (!e || e.type !== "message" || !e.message || e.message.role !== "user") continue;
    const text = extractText(e.message.content);
    if (text.trim() === "") continue;
    return { entryId: e.id, parentId: e.parentId, text };
  }
  return null;
}

/**
 * 决定 navigateTree 的目标：就是该 user 条目自己的 id。
 *
 * 不需要「目标恰是 leaf」的特判，也不用传 leafId：宿主对 user 目标一律返回
 * newLeafId = entry.parentId（dist/core/agent-session.js resolveTreeNavigationTarget），
 * 而它的 no-op 早退条件是 `targetId === oldLeafId && newLeafId === targetId`——
 * parentId 永远不会等于条目自己的 id，所以哪怕文件末条正是这条 user 消息
 * （崩溃 resume 场景）也一定真的移动 leaf。
 * parentId 为 null（会话首条消息）时宿主自己把 leaf 清空到根（含刷新内存视图），
 * 扩展不需要、也不许碰 SessionManager 的写接口。
 */
export function resolveUndoStep(found: UndoFound): UndoStep {
  return { kind: "navigate", targetId: found.entryId };
}
