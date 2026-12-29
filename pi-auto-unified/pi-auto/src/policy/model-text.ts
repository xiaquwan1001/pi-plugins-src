import type { Assessment, ModelPolicy } from "pi-auto-core/model-policy";

export type HandoffRoute = "tool" | "manual" | "report";
// Persisted custom types must still suppress duplicate reminders after upgrade.
export const HANDOFF_TYPE = "pi-astra-guard:handoff";
export const CONTINUE_TYPE = "pi-astra-guard:continue";
export const HANDOFF_MARKER = "【pi-auto 自动交接】";
export const CONTINUE_MARKER = "【pi-auto 短会话续做】";

export function formatGuardStatus(a: Assessment, config: ModelPolicy) {
  if (!a?.active) return null;
  const c = a.counts;
  const warn = a.needsHandoff || a.atHardCap;
  const shortTag = a.short ? " · 短" : "";
  const maxRounds = config.maxAssistantTurns;
  const maxTools = config.maxToolCalls;
  return `${config.label} 轮 ${c.assistantTurns}/${maxRounds} 工 ${c.toolCalls}/${maxTools} 用 ${c.userTurns}${warn ? " ⚠" : ""}${shortTag}`;
}

const labels: Record<string, string> = { assistant_turns: "助手轮次到线", tool_calls: "工具调用到线", context_tokens: "上下文接近交接线" };

/** 扩展提醒不是新的用户授权；特别是只缺用户发言时不能靠自动续做弥补。 */
export function continueInstruction(a: Assessment, config: ModelPolicy) {
  const c = a.counts;
  return [
    `${CONTINUE_MARKER} 本地统计：有效助手 ${c.validAssistantTurns}/${config.minAssistantTurns} 轮，工具调用 ${c.toolCalls}/${config.minToolCalls} 次。此为插件提醒，不是用户发言。`,
    "手上的活做完了就看看 peer 状态，审计仓库，方便后续任务调度。",
  ].join("\n");
}

/** 交接只选一种路径。主会话由 pi-agent-handoff 归档并派发，子代理只能回报。 */
export function handoffInstruction(a: Assessment, route: HandoffRoute = "tool") {
  const c = a.counts;
  const tokenPart = a.contextTokens != null ? ` / 上下文约 ${a.contextTokens} tokens` : "";
  const header = `${HANDOFF_MARKER} 已到安全交接点（${a.handoffReasons.map((r) => labels[r]).join("、")}；助手 ${c.assistantTurns} 轮 / 工具调用 ${c.toolCalls} 次 / user 消息 ${c.userTurns} 条${tokenPart}）。`;
  if (route === "report") {
    return [header, "只向派发方报告已完成改动、实际验证证据、缺口与副作用，按原输出约定收尾。不要换会话、写共享交接文件或继续派发；不得泄露凭据。"].join("\n");
  }
  const tool = route === "tool";
  return [
    header,
    "若工作已完成、需人工决定或没有授权，直接回报并停止，不要交接。仅在仍有已授权的后续任务时按以下步骤办理：",
    tool
      ? "单独调用 pi-agent-handoff 的 session_handoff({goal, brief, acceptance}) 工具，不要只回复文字、手写交接文件或与别的工具并行。默认省略 model，不能传空字符串；指定时须用完整的 provider/model。goal 写一句话目标，acceptance 给出可执行命令和期望结果。brief 自包含（40 字符至 32 KiB），包含以下五节："
      : "自动交接关闭、预算不足或工具不可用。直接回复以下五节完整内容并停止；不要另写 HANDOFF.md。",
    "1. 当前总目标与验收标准。",
    "2. 已完成改动清单（绝对路径、关键符号与改动要点）。",
    "3. 已运行验证与真实结果（命令、通过项、失败摘要）。",
    "4. 未完成事项与下一步第一条指令（1~3 步）。",
    "5. 关键约束与已排雷结论。",
    ...(tool ? ["提交成功即停止，不能据此认定已换手。工具明确未派发且允许纠错时，修正参数后立即单独重试一次，不等用户催促。结果不明或再次失败先核查，不重复派发。"] : []),
    "交接内容、回复和日志严禁包含真实凭据、密钥或私有代码。",
  ].join("\n");
}

export function handoffCorrection(field: "model" | "brief") {
  return `【pi-auto 交接纠错】上次交接未派发。若授权仍有效、任务未完成且预算允许，请按工具反馈修正 ${field}，保留其余参数，立即单独再次调用 session_handoff 一次，无需等用户。无法安全修正则说明阻塞。`;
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
    `- 助手 ${config.handoffAssistantTurns} 轮、工具 ${config.handoffToolCalls} 次或上下文 ${config.handoffContextTokens} tokens 任一到线即收尾。`,
    child
      ? "- 受派任务只在授权范围内工作，遵守只读/输出约定；到线立即回报已完成、证据、缺口与副作用。不要换会话、写共享交接文件或自行派发。"
      : submitted ? `- ${submitted}`
      : route === "tool"
        ? "- 到线收尾后仅在仍有授权工作、未完成且有预算时单独调用 session_handoff({goal, brief, acceptance})；brief 包含目标、改动路径、真实验证、下一步和约束，交接插件负责归档和启动新会话。"
        : "- 到线时直接回复五节内容并停止，不另写 HANDOFF.md。",
    "- 子任务未确认守卫回执及实际命中时明确预算与检查点；在途等待，完成验收，失败先核查，已交接不重复派发。保护密钥与私有代码。",
    ...(meter ? ["- context_usage 可查看本会话上下文与轮次；本地读数不代表上游判定。"] : []),
  ].join("\n");
}
