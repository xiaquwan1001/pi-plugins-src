// guard-utils.mjs —— 会话守卫的纯 helper：字节格式化、通知、文件大小、实例值规范化。
import fs from "node:fs";

export const fmtBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
};

export const notify = (ctx, message, level) => {
  if (!ctx) return;
  try {
    ctx.ui.notify(message, level);
  } catch {
    /* notify 不是关键路径 */
  }
};

export function statSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}

/** 实例值规范化折叠的一次性告警（与 `src/paths.mjs:warnInstanceFold` 同一口径；只提示，不改判定）。 */
let guardInstanceFoldWarned = false;
export function normalizeGuardInstance(raw) {
  const text = String(raw ?? "");
  if (text === "") return "";
  const normalized = text.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32);
  if (normalized !== text && !guardInstanceFoldWarned) {
    guardInstanceFoldWarned = true;
    console.warn(
      `🛟 实例值 ${JSON.stringify(text)} 被规范化折叠成 ${JSON.stringify(normalized)}（只留 [A-Za-z0-9_.-]、最长 32 字符）；` +
        "不同原始值可能落到同一身份，宿主要给每个会话唯一且合规的实例值。",
    );
  }
  return normalized;
}
