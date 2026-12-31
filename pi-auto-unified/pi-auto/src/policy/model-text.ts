import { fileURLToPath } from "node:url";
import type { Assessment, ModelPolicy } from "pi-auto-core/model-policy";

const policyDoc = fileURLToPath(new URL("../../docs/model-policy.md", import.meta.url));

export type HandoffRoute = "tool" | "manual" | "report" | "worker";
// Persisted custom types must still suppress duplicate reminders after upgrade.
export const HANDOFF_TYPE = "pi-astra-guard:handoff";
export const TURN_WARNING_TYPE = "pi-astra-guard:turn-warning";
export const CONTINUE_TYPE = "pi-astra-guard:continue";
export const WAIT_WARNING_TYPE = "pi-astra-guard:wait-warning";
export const HANDOFF_MARKER = "【pi-auto 自动交接】";
export const CONTINUE_MARKER = "【pi-auto 可选】";

export function toolCount(calls: number, config: ModelPolicy) {
  return config.maxToolCalls === undefined ? String(calls) : `${calls}/${config.maxToolCalls}`;
}

export function formatGuardStatus(a: Assessment, config: ModelPolicy) {
  if (!a?.active) return null;
  const c = a.counts;
  const warn = a.needsHandoff || a.atHardCap;
  const shortTag = a.short ? " · 短" : "";
  const maxRounds = config.maxAssistantTurns;
  return `${config.label} 轮 ${c.assistantTurns}/${maxRounds} 工 ${toolCount(c.toolCalls, config)} 用 ${c.userTurns}${warn ? " ⚠" : ""}${shortTag}`;
}

export const turnWarning = "【pi-auto 轮次预警】请快速收尾，做不完交接";
export const reportTurnWarning = "【pi-auto 轮次预警】请快速收尾，直接回报进度和未完成项。";

// 只报触发项，累计读数留给 context_usage 和 /astra-guard。
const labels: Record<string, string> = { assistant_turns: "轮次", tool_calls: "工具调用", context_tokens: "上下文" };
function threshold(a: Assessment) {
  return a.handoffReasons.map(r => labels[r]).join("、") + "到线";
}

export function continueInstruction(reason: "short" | "unfinished", pointer?: string) {
  return reason === "short"
    ? `${CONTINUE_MARKER}空闲可看项目待办（${pointer ?? "TODO 或任务板"}）；在忙或等回调可忽略。`
    : "【pi-auto 任务续做】继续已授权的待办或验证，完成后回报。";
}

/** 仅附在已有工具后续轮，不把待核查误报成仍在运行。 */
export function waitWarning(a: Assessment) {
  return `【pi-auto 等待期预警】${threshold(a)}。回报待确认项；在途等待，失败先核查，不重派。`;
}

/** 只提示当前路径；参数细则由工具声明提供，纠错按实际拒收结果提示。 */
export function handoffInstruction(a: Assessment, route: HandoffRoute = "tool") {
  const header = `${route === "tool" || route === "worker" ? HANDOFF_MARKER : "【pi-auto 收尾】"}${threshold(a)}。`;
  if (route === "worker") {
    return header + "已完成按原约定验收回报；无授权、预算不足或真阻塞时回报停止。到线本身不是 block 理由。\n" +
      "否则单独调用 session_handoff({goal, brief, acceptance}) 接续原任务，写明改动、实测、下一步和剩余预算，不抄旧回报命令。受理即停，不重领、不派单。";
  }
  if (route === "report") {
    return header + "只向派发方报告改动、实测结果、缺口和副作用；不换会话、不派发。";
  }
  const stop = "已完成、无授权或需人工决定时，回报并停止。";
  const outline = "目标与验收、改动路径、实测结果、下一步、约束";
  if (route === "manual") {
    return `${header}${stop}\n否则分五节回复后停止：${outline}。不另写 HANDOFF.md。`;
  }
  return `${header}${stop}\n否则单独调用 session_handoff({goal, brief, acceptance})。` +
    `brief 五节：${outline}。受理即停，不代表已换手；结果不明先核查，不重派。`;
}

export function handoffCorrection(field: "model" | "brief") {
  return `【pi-auto 交接纠错】未派发。若仍有授权、任务未完且预算允许，仅修正 ${field}，立即单独再次调用 session_handoff 一次；否则回报阻塞。`;
}

export const resumeGuidance = "子任务先查 subagent_status；parentSession 不授予 resume 权限，未获 pi-subagents 接管授权时只核验已有结果，不重派。";

export function submittedGuidance(confirmed: boolean) {
  return confirmed
    ? "本会话已标记换手，请在接管会话继续；原会话只核查，不重交、不重派。"
    : "本会话交接已提交，未确认换手。核对交接审计的 swapped 和接管会话 ID；已换手请到接管会话继续，否则先核查派发结果。不要并行写入、重交或重派。";
}

/** 每条路径的提示在同一工具配置下保持稳定，不拼计数或历史内容。 */
export function guardSystemSection(route: HandoffRoute, config: ModelPolicy, meter = true, submitted?: string) {
  const child = route === "report";
  return [
    ...config.guidelines,
    ...(config.blockCompaction ? ["- 不压缩。"] : []),
    ...(config.blockModelSwitch ? ["- 不切换到未受控模型。"] : []),
    child
      ? "- 受派任务遵守授权、只读及输出约定；到线只回报进展、证据、缺口和副作用。不换会话、不写共享交接文件、不派发。"
      : submitted ? `- ${submitted}`
      : route === "worker"
        ? "- 只做受派任务，遵守原授权、预算及输出约定。到线未完成且预算允许时单独调用 session_handoff 接续同一任务；不重领、不派单、不写共享交接文件。"
      : route === "tool"
        ? "- 收到交接提醒即收尾。仅在授权工作未完成且预算允许时单独调用 session_handoff。"
        : "- 到线按提醒收尾；需手动交接时只回复五节内容，不另写 HANDOFF.md。",
    "- 保护凭据和私有代码。",
    ...(!child && route !== "worker" && !submitted ? ["- 子任务设预算与检查点；在途等待，完成验收，失败先核查，不重派。"] : []),
    ...(meter ? ["- 本地用量（按需）：context_usage。"] : []),
    `- 上游要求（按需）：${policyDoc}`,
  ].join("\n");
}
