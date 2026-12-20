import os from "node:os";
import path from "node:path";
/**
 * Resolve the gateway state directory (vendored adaptation; upstream was OpenClaw's
 * OPENCLAW_STATE_DIR / CLAWDBOT_STATE_DIR / ~/.openclaw). Honors PI_WECHAT_STATE like the
 * gateway itself, defaulting to ~/.pi/wechat, so the vendored closure never touches ~/.openclaw.
 */
export function resolveStateDir() {
    const fromEnv = process.env.PI_WECHAT_STATE;
    if (typeof fromEnv === "string" && fromEnv.trim())
        return fromEnv.trim();
    const fromHome = process.env.HOME;
    const home = typeof fromHome === "string" && fromHome.trim() ? fromHome.trim() : os.homedir();
    return path.join(home, ".pi", "wechat");
}
//# sourceMappingURL=state-dir.js.map