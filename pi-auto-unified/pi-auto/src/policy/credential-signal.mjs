/** No host imports. The installed skill runs under Node, not Pi's TS loader. */
export const SESSION_STOP = "credential_risk:session_stopped";

/** Only for failed provider messages. Do not inspect conversation text or tool output. */
export function providerError(raw) {
  if (typeof raw !== "string") return;
  const text = raw.trim().replace(/^(?:Error:\s*)?(?:HTTP\s*)?\d{3}\s*[:：-]?\s*/i, "");
  if (!text.startsWith("{")) return { message: text };
  try {
    const body = JSON.parse(text);
    return { code: body?.error?.code, outerCode: body?.code, message: body?.error?.message ?? body?.message };
  } catch { return; }
}

export function credentialSignal(message) {
  if (typeof message !== "string") return;
  if (message === SESSION_STOP || message.startsWith("This session was stopped due to a possible key, token or sign-in credential.")) return SESSION_STOP;
  if (message === "credential_risk" || message.startsWith("Request blocked before forwarding because it may contain credentials.") ||
      message.startsWith("Request blocked because it may contain credentials.") ||
      /请求中疑似包含(?:敏感)?凭据|转发前(?:已)?(?:疑似凭据拦截|拦截[:：， ]*疑似凭据)/.test(message)) return "credential_risk";
  if (message.startsWith("Request blocked before forwarding. Check the conversation and tool output for the following possible")) {
    const reason = message.slice(0, 512);
    if (/\bdatabases?\b/i.test(reason) && /\bpasswords?\b/i.test(reason)) return "credential_risk";
  }
}

export function credentialFailure(m) {
  if (m?.role !== "assistant" || m.stopReason !== "error") return;
  const raw = providerError(m.errorMessage), nested = providerError(m.error?.message);
  const reason = credentialSignal(raw?.message) ?? credentialSignal(nested?.message);
  if (reason) return reason;
  if ([m.error?.code, raw?.code, raw?.outerCode, nested?.code, nested?.outerCode].includes("credential_risk")) return "credential_risk";
}
