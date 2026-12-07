/**
 * pi-undo — 栈式撤销（极简自建版）
 *
 * /undo（alt+u）每按一次撤回「当前分支上最后一条 user 消息」，可连按逐级回退，
 * 顺序即栈序（与原生 /tree 手动点上一条等价）。被撤的条目仍留在会话树里作为
 * 兄弟分支，需要找回时用 /tree —— 本插件不做 redo、不做编辑器历史。
 *
 * 只做四件事：导航 leaf → 回填编辑器 → 落哨兵（防 resume 复活）→ 维护草稿归属。
 * 队列取回（排队 steer/followUp）交给官方 alt+up，不碰宿主 TUI 内部结构。
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { findLastUserEntry, resolveUndoStep, type BranchEntryLike } from "../src/undo.ts";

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

  const sidOf = (ctx: ExtensionCommandContext): string => {
    try {
      return ctx.sessionManager.getSessionId() ?? "__global__";
    } catch {
      return "__global__";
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

    // 1) 执行中：navigateTree 不接受活跃轮，先 abort 再等 idle
    if (!ctx.isIdle()) {
      try {
        ctx.abort();
      } catch {}
      try {
        await ctx.waitForIdle();
      } catch {}
      if (!ctx.isIdle()) {
        notify("Abort did not settle, try again");
        return;
      }
    }

    // 2) 队列里有待发文本：交给官方 dequeue（alt+up），不动会话树
    try {
      if (ctx.hasPendingMessages()) {
        notify("Queued messages pending — press alt+up to recall them, then retry");
        return;
      }
    } catch {}

    // 3) 草稿守卫：空编辑器，或内容正是上次撤销的回填（我们自己写的）
    let draft = "";
    try {
      draft = ctx.ui.getEditorText() ?? "";
    } catch {}
    if (draft.trim() !== "" && draft !== filledByUndo.get(sid)) {
      notify("Editor has draft, clear it first");
      return;
    }

    // 4) 找当前分支上最后一条 user 消息
    let branch: readonly BranchEntryLike[] = [];
    try {
      branch = ctx.sessionManager.getBranch() as unknown as readonly BranchEntryLike[];
    } catch {
      branch = [];
    }
    const found = findLastUserEntry(branch);
    if (!found) {
      notify("No message to undo");
      return;
    }

    const leafBefore = ctx.sessionManager.getLeafId();
    const step = resolveUndoStep(found, leafBefore);

    // 5) 导航；结果字段不可信（no-op 早退同样返回 cancelled:false），以 leaf 是否实际移动为准
    let moved = false;
    let resetRoot = false;
    try {
      if (step.kind === "reset-root") {
        const sm = ctx.sessionManager as unknown as { resetLeaf?: () => void };
        if (typeof sm.resetLeaf !== "function") {
          notify("Hard undo unavailable here");
          return;
        }
        sm.resetLeaf();
        moved = true;
        resetRoot = true;
      } else {
        const result = await ctx.navigateTree(step.targetId, { summarize: false });
        const cancelled = (result as { cancelled?: boolean } | undefined)?.cancelled === true;
        moved = !cancelled && ctx.sessionManager.getLeafId() !== leafBefore;
      }
    } catch (e) {
      notify(`Undo failed: ${errText(e)}`);
      return;
    }
    if (!moved) {
      notify("Undo did not take effect, try again");
      return;
    }

    // 6) 回填编辑器（宿主的 navigateTree 只在编辑器为空时回填，这里显式覆盖上次回填）
    try {
      ctx.ui.setEditorText(found.text);
      filledByUndo.set(sid, found.text);
    } catch {}

    // 7) 哨兵落盘：不落的话 resume 会按旧末条重建 leaf，被撤消息复活
    try {
      pi.appendEntry(PIN_ENTRY, { v: 1, at: found.parentId ?? null });
    } catch {}

    if (resetRoot) {
      notify("Undone on disk. In-memory view not refreshed — restart or /new to apply.", "warning");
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
        await pi.sendUserMessage(SHORTCUT_DELEGATE, { expandPromptTemplates: true });
      },
    });
  } catch (e) {
    shortcutError = errText(e);
  }

  // 新一轮开始：编辑器内容已提交，不再归撤销所有
  pi.on("before_agent_start", async (_e, ctx) => {
    filledByUndo.delete(sidOf(ctx as unknown as ExtensionCommandContext));
  });

  pi.on("session_start", async (_e, ctx) => {
    filledByUndo.delete(sidOf(ctx as unknown as ExtensionCommandContext));
    if (shortcutError) {
      try {
        ctx.ui.notify(`pi-undo：快捷键 ${SHORTCUT} 注册失败（${shortcutError}）；/undo 仍可用。`, "warning");
      } catch {}
      shortcutError = undefined;
    }
  });

  pi.on("session_shutdown", async (_e, ctx) => {
    filledByUndo.delete(sidOf(ctx as unknown as ExtensionCommandContext));
  });
}
