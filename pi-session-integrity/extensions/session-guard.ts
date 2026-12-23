/**
 * session-guard（pi 侧装配层）—— 会话「多进程同写」风险守卫。逻辑全在 ../core.mjs。
 *
 * 设计口径（2026-12-07 重定位，0.4.0）：
 *   - **不再给每个会话留副本**：0.3.0 的 `session-history/` 全库镜像已停写（硬件稳定、断电损失由夜间
 *     收尾 agent 兜；镜像只有占用没有收益）。旧目录用 CLI `pi-session-integrity legacy --purge` 显式清
 *     （`legacy` 作为 CLI 兼容别名保留到 1.0；状态行与 `-check` 体检各报一行）。
 *   - **只在「同一份会话文件可能被两个进程同时追加」时动**：
 *       硬信号（另一个活进程确实拿着它）→ claim 心跳 / /proc 写 fd → 一条告警 + 分歧点快照 +
 *       （`/resume` 进这样的会话时）拒绝切换；
 *       软信号（我们空闲时文件却变长/变短）→ 只报告，不据此动手（可能是 pi 自己写的，误报代价高）。
 *   - 唯一常驻落盘是 claim 心跳（几行 JSON，不是历史副本）。
 *
 * 钩子：session_start / agent_start / agent_settled / session_compact / session_before_switch / session_shutdown / 定时。
 * 命令：`/session-integrity`、`-check`、`-fork`、`-conflicts`、`-audit`（`/session-guard*` 为别名）。
 *
 * 本文件只做装配（2026-12-08 拆分，原 800 行单文件）：
 *   `src/core-loader.mjs`  core 的内容寻址副本装载 + 契约版本闸（`loadCore`）
 *   `src/guard.mjs`        状态机 + 6 个钩子（`createGuard`：env 在工厂里读）
 *   `src/commands.mjs`     5 条命令 + `forkEscape`（`registerCommands`，依赖由这里注入）
 * 三个模块都从**副本目录**载入（`importRuntimeModule`），否则 `/reload` 后拿到的是旧模块（见 core-loader 文件头）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type * as CoreModule from "../core.mjs";

declare const __dirname: string | undefined;

/**
 * 扩展自己的目录。pi/jiti 把扩展编成 `data:` URL（`import.meta.url` 不可用于定位），但会注入 `__dirname`；
 * Node ESM（`npm run check` 冒烟）反过来只有 `import.meta.url`。两条都试，且都要能验证到文件真的存在。
 */
function extensionDir(): string {
  try {
    const meta = import.meta.url;
    if (typeof meta === "string" && meta.startsWith("file:")) {
      const dir = path.dirname(fileURLToPath(meta));
      if (fs.existsSync(path.join(dir, "session-guard.ts"))) return dir;
    }
  } catch {
    /* 有些加载器不给 import.meta，落到下面的 __dirname */
  }
  if (typeof __dirname === "string" && __dirname && fs.existsSync(path.join(__dirname, "session-guard.ts"))) {
    return __dirname;
  }
  throw new Error("无法定位扩展目录（session-guard.ts）：import.meta.url 与 __dirname 都不可用");
}

const EXTENSION_DIR = extensionDir();

/**
 * 装载器本身按源文件动态载入（jiti 按文件名缓存 `.mjs`，动态 import 同样命中该缓存）：
 * 它只负责「算哈希 + 拷贝 + 版本闸」，陈旧不影响读到新的 core/guard/commands（那三样都从副本目录走）；
 * 真要改装载机制（哈希口径、副本布局），重启 pi 而不是 `/reload`。
 */
const loaderUrl = pathToFileURL(path.resolve(EXTENSION_DIR, "..", "src", "core-loader.mjs")).href;
const { loadCore, importRuntimeModule } = await import(loaderUrl);
const { core, coreStatus } = (await loadCore({ extensionDir: EXTENSION_DIR })) as {
  core: typeof CoreModule;
  coreStatus: { runtimeDir: string; hash: string; apiVersion: number; expectedApiVersion: number };
};
const { createGuard } = await importRuntimeModule(coreStatus, "src/guard.mjs");
const { registerCommands } = await importRuntimeModule(coreStatus, "src/commands.mjs");

export default function sessionGuard(pi: ExtensionAPI) {
  const guard = createGuard(pi, { core });
  registerCommands(pi, { core, guard });
}
