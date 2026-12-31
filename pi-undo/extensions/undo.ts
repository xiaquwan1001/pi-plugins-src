/**
 * pi-undo — 栈式撤销（极简自建版）
 *
 * /undo（alt+u）每按一次撤回「当前分支上最后一条 user 消息」，可连按逐级回退，
 * 顺序即栈序（与原生 /tree 手动点上一条等价）。被撤的条目仍留在会话树里作为
 * 兄弟分支，需要找回时用 /tree —— 本插件不做 redo、不做编辑器历史。
 *
 * 只做四件事：导航 leaf → 回填编辑器 → 落哨兵（防 resume 复活）→ 维护草稿归属。
 * 导航一律走 `ctx.navigateTree(userEntryId)`：宿主对 user 目标自己把 leaf 移到它的 parent，
 * parentId 为 null（会话首条消息）时宿主自己把 leaf 清空到根 + 刷新内存视图，
 * 扩展不碰 SessionManager 的写接口。
 * 队列取回（排队 steer/followUp）交给官方 alt+up，不碰宿主 TUI 内部结构。
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { injectCommand } from "pi-session-inject";
import { findLastUserEntry, resolveUndoStep } from "../src/undo.ts";

/** 硬撤销后追加的哨兵条目：不进 LLM 上下文、不渲染，只把分支终点钉进磁盘（resume 按文件末条重建 leaf） */
const PIN_ENTRY = "pi-undo-pin";
const SHORTCUT = "alt+u";
/** alt+u 由扩展声明；与 /undo 共用一条执行路径（见下方 registerShortcut 注释） */
const SHORTCUT_DELEGATE = "/undo";

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export default function (pi: ExtensionAPI) {
  /**
   * 每个 session 记录「上一次撤销写进编辑器的文本」。
   * 这是唯一允许被覆盖的非空编辑器内容 —— 用户自己敲的草稿一律拦截，
   * 而上次撤销的回填物必须允许覆盖，否则第二次撤销必被草稿守卫挡住（原版只能撤一次的根因之一）。
   */
  const filledByUndo = new Map<string, string>();

  /**
   * 只读会话 id。形参只声明真正用到的形状：命令 ctx 与事件 ctx 的 `sessionManager` 都满足它
   * （宿主 `ReadonlySessionManager.getSessionId`），所以不必从事件 ctx 来回 cast。
   */
  const sidOf = (ctx: { sessionManager: { getSessionId(): string | null } }): string => {
    try {
      return ctx.sessionManager.getSessionId() ?? "";
    } catch {
      return "";
    }
  };

  const undo = async (ctx: ExtensionCommandContext): Promise<void> => {
    if (!ctx.hasUI) return;
    const sid = sidOf(ctx);
    const notify = (msg: string, level: "info" | "warning" | "error" = "warning"): void => {
      try {
        ctx.ui.notify(msg, level);
      } catch {}
    };

    // 只读预检：拒绝时不能打断正在执行的任务。读失败也不能假定编辑器或队列为空。
    const preflight = (previousLeaf?: string) => {
      if (!sid) return "Undo unavailable: cannot identify session";
      if (ctx.hasPendingMessages()) return "Queued messages pending — press alt+up to recall them, then retry";
      const draft = ctx.ui.getEditorText();
      if (draft.trim() !== "" && draft !== filledByUndo.get(sid)) return "Editor has draft, clear it first";
      const branch = ctx.sessionManager.getBranch();
      const found = findLastUserEntry(branch);
      if (!found?.entryId) return "No message to undo";
      const leaf = ctx.sessionManager.getLeafId();
      if (!leaf || leaf !== branch.at(-1)?.id || typeof ctx.navigateTree !== "function" ||
          typeof ctx.ui.setEditorText !== "function" || typeof pi.appendEntry !== "function" ||
          (found.parentId !== null && !branch.some((entry) => entry.id === found.parentId))) {
        return "Undo unavailable, try again";
      }
      // abort 可追加助手/工具尾条，但不能已切换到另一分支。
      if (previousLeaf && !branch.some((entry) => entry.id === previousLeaf)) return "Undo branch changed, try again";
      return { draft, found, leaf };
    };

    try {
      const plan = preflight();
      if (typeof plan === "string") return notify(plan);
      const { found, draft } = plan;
      if (!ctx.isIdle()) {
        if (typeof ctx.waitForIdle !== "function") return notify("Undo unavailable, try again");
        ctx.abort();
        await ctx.waitForIdle();
        if (!ctx.isIdle()) return notify("Abort did not settle, try again");
        if (!ctx.hasUI || sidOf(ctx) !== sid) return notify("Undo session changed, try again");
        const current = preflight(plan.leaf);
        if (typeof current === "string") return notify(current);
        if (current.draft !== draft || current.found.entryId !== found.entryId ||
            current.found.parentId !== found.parentId || current.found.text !== found.text) {
          return notify("Undo target or draft changed, try again");
        }
      }

      const step = resolveUndoStep(found);
      const result = await ctx.navigateTree(step.targetId, { summarize: false });
      if (result.cancelled || sidOf(ctx) !== sid || ctx.sessionManager.getLeafId() !== found.parentId) {
        return notify("Undo did not take effect, try again");
      }

      // 导航期间也可能有输入；只替换未变化的编辑器，或认领宿主已完成的回填。
      filledByUndo.delete(sid);
      try {
        const now = ctx.ui.getEditorText();
        if (ctx.isIdle() && !ctx.hasPendingMessages() && (now === draft || now === found.text)) {
          if (now !== found.text) ctx.ui.setEditorText(found.text);
          filledByUndo.set(sid, found.text);
        } else {
          notify("Editor changed during undo, kept draft");
        }
      } catch {
        notify("Undo moved the branch but could not restore editor text");
      }

      // 即使保留了新草稿，真实移动后仍需钉住落点，防止 resume 复活旧消息。
      pi.appendEntry(PIN_ENTRY, { v: 1, at: found.parentId ?? null });
    } catch (e) {
      notify(`Undo failed: ${errText(e)}`);
    }
  };

  pi.registerCommand("undo", {
    description: "Undo last prompt to editor (stack: press again to step further back; /tree can recover)",
    handler: async (_args, ctx) => {
      await undo(ctx);
    },
  });

  // 快捷键注册失败不能写 stderr（TUI 不接管 console，会盖到输入区）；留到 session_start
  // 用 ctx.ui.notify 说一次，/undo 本身仍可用。
  let shortcutError: string | undefined;
  try {
    pi.registerShortcut(SHORTCUT as never, {
      description: "Undo last prompt to editor (stack, delegates to /undo)",
      handler: async () => {
        // 快捷键注入的 ctx 缺 navigateTree 等 session-control 能力，委托命令管道保证与手敲 /undo 同一条路径。
        // expandPromptTemplates 必须显式 true，否则 /undo 不会被当成扩展命令派发。
        await injectCommand(pi, SHORTCUT_DELEGATE);
      },
    });
  } catch (e) {
    shortcutError = errText(e);
  }

  // 新一轮开始：编辑器内容已提交，不再归撤销所有
  pi.on("before_agent_start", async (_e, ctx) => {
    filledByUndo.delete(sidOf(ctx));
  });

  pi.on("session_start", async (_e, ctx) => {
    filledByUndo.delete(sidOf(ctx));
    if (shortcutError) {
      try {
        ctx.ui.notify(`pi-undo：快捷键 ${SHORTCUT} 注册失败（${shortcutError}）；/undo 仍可用。`, "warning");
      } catch {}
      shortcutError = undefined;
    }
  });

  pi.on("session_shutdown", async (_e, ctx) => {
    filledByUndo.delete(sidOf(ctx));
  });
}
