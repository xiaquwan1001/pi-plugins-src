/**
 * 纯函数层：栈式撤销的判定，不碰 pi API，便于离线单测。
 *
 * 语义：每次撤销「当前分支上最后一条 user 消息」——把 leaf 移到它的 parent。
 * 被撤掉的那条仍留在会话树里作兄弟分支，靠原生 /tree 找回（本插件不做 redo）。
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

export type UndoStep =
  | { kind: "navigate"; targetId: string }
  | { kind: "reset-root" };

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
 * 决定 navigateTree 的目标。
 *
 * 正常情况直接把 user 条目交给宿主（宿主对 user 目标特判为 leaf=parentId）。
 * 目标恰是当前 leaf 时不能用它自己当目标：宿主的 no-op 早退会静默不改任何东西
 * （崩溃 resume 后文件末条正是该 user 消息就是这种场景），改以 parentId 为目标；
 * 首条消息本身是 leaf 时没有可导航目标，走 resetRoot。
 */
export function resolveUndoStep(found: UndoFound, leafId: string | null | undefined): UndoStep {
  if (leafId !== undefined && leafId === found.entryId) {
    if (found.parentId !== null) return { kind: "navigate", targetId: found.parentId };
    return { kind: "reset-root" };
  }
  return { kind: "navigate", targetId: found.entryId };
}
