/**
 * session-guard（pi 侧适配层）—— 会话「多进程同写」风险守卫。逻辑全在 ../core.mjs。
 *
 * 设计口径（2026-12-07 重定位，0.4.0）：
 *   - **不再给每个会话留副本**：0.3.0 的 `session-history/` 全库镜像已停写（硬件稳定、断电损失由夜间
 *     收尾 agent 兜；镜像只有占用没有收益）。旧目录用 `/session-integrity-legacy purge` 显式清。
 *   - **只在「同一份会话文件可能被两个进程同时追加」时动**：
 *       硬信号（另一个活进程确实拿着它）→ claim 心跳 / /proc 写 fd → 一条告警 + 分歧点快照 +
 *       （`/resume` 进这样的会话时）拒绝切换；
 *       软信号（我们空闲时文件却变长/变短）→ 只报告，不据此动手（可能是 pi 自己写的，误报代价高）。
 *   - 唯一常驻落盘是 claim 心跳（几行 JSON，不是历史副本）。
 *
 * 钩子：session_start / agent_start / agent_settled / session_compact / session_before_switch / session_shutdown / 定时。
 * 命令：`/session-integrity`、`-check`、`-fork`、`-conflicts`、`-legacy`（`/session-guard*` 为别名）。
 */
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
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

const CORE_PATH = path.resolve(extensionDir(), "..", "core.mjs");
const CORE_SRC_DIR = path.resolve(extensionDir(), "..", "src");

/**
 * core.mjs 的「内容寻址运行时副本」路径。
 *
 * 为什么不能直接 import 源码、也不能靠 URL 加查询串：pi 的 `/reload` 只重新编译扩展，**不清模块缓存**；
 * 而 pi 的加载器（jiti）对自己 import 的 `.mjs` 按文件名缓存，**忽略查询串**（实测：`?m=<mtime>` 仍返回旧模块），
 * 于是 reload 后会拿到进程首次加载的旧 core（0.4.0 事故：`(0,_core.detectConflicts) is not a function`）。
 * 用 sha1(内容) 命名副本，内容一变路径就变，原生 ESM 与 jiti 的缓存都必然穿透；副本很小且只在内容变化时才写。
 */
function resolveStateDir(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "session-integrity");
}

/**
 * 运行时副本落在 `<agentDir>/session-integrity/runtime/`，离开了包目录 ⇒ 裸 import（`pi-plugin-kit`）解析不到。
 * 把 kit 的两个文件复制成副本旁边的 `node_modules/pi-plugin-kit`，让 Node 解析从 runtime 目录就能找到它。
 * 解析/复制失败时不抛：让真正的 import 去报错（错误信息更贴近事实）。
 */
function ensureKitRuntime(dir: string): void {
  try {
    const kitEntry = createRequire(CORE_PATH).resolve("pi-plugin-kit");
    const kitDir = path.dirname(kitEntry);
    const dest = path.join(dir, "node_modules", "pi-plugin-kit");
    fs.mkdirSync(dest, { recursive: true });
    for (const name of ["index.mjs", "package.json"]) fs.copyFileSync(path.join(kitDir, name), path.join(dest, name));
  } catch {
    /* 让 import 自己失败，错误里有真实原因 */
  }
}

/**
 * core.mjs 现在只是 re-export 面（`./src/*.mjs`）：副本必须搬**整张图**，只搬 core.mjs 会在 runtime
 * 目录里解析不到兄弟文件。src 里的文件同样要按内容换路径 —— 否则改 `src/` 后 reload 拿到的还是旧模块。
 */
function coreGraph(): Array<{ rel: string; file: string }> {
  const rows: Array<{ rel: string; file: string }> = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(CORE_SRC_DIR).filter((name) => name.endsWith(".mjs")).sort();
  } catch {
    /* 没有 src/：让下面的 import 自己报错（错误信息比这里猜的准） */
  }
  for (const name of names) rows.push({ rel: `src/${name}`, file: path.join(CORE_SRC_DIR, name) });
  rows.push({ rel: "core.mjs", file: CORE_PATH });
  return rows;
}

/**
 * 副本按**全图内容**的 sha1 命名：`runtime/core-<hash>.mjs/`（一棵目录：`core.mjs` + `src/`）。
 * 目录名沿用 `core-<hash>.mjs` 的形状是有意的：`test/reload-cache.test.mjs` 的判据就是「runtime 下
 * 出现 ≥2 个 `core-…mjs` 条目」，这条回归不该因为内部拆分而改口径。
 */
function runtimeCorePath(): string {
  const graph = coreGraph();
  const digest = crypto.createHash("sha1");
  for (const row of graph) digest.update(row.rel).update("\u0000").update(fs.readFileSync(row.file));
  const hash = digest.digest("hex").slice(0, 12);
  const dir = path.join(resolveStateDir(), "runtime");
  const out = path.join(dir, `core-${hash}.mjs`);
  const entry = path.join(out, "core.mjs");
  if (!fs.existsSync(entry)) {
    // 写入顺序 = 先 src/ 最后 core.mjs：`core.mjs` 在场就表示这棵树是完整的，
    // 不需要 tmp 目录 + rename（两个进程同时写的是同一份字节）。
    for (const row of graph) {
      const dest = path.join(out, row.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(row.file, dest);
    }
    // 只保留最近 5 份副本（旧内容不再需要；删已加载的文件不影响运行中的进程）
    try {
      const stale = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith("core-") && name !== `core-${hash}.mjs`)
        .map((name) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(5);
      for (const row of stale) fs.rmSync(path.join(dir, row.name), { recursive: true, force: true });
    } catch {
      /* 清理不是关键路径 */
    }
  }
  ensureKitRuntime(out);
  return entry;
}

/** 扩展写死它认的 core 契约版本：core 契约变了就要求重启 pi，而不是半新半旧地跑。 */
const CORE_API_VERSION_EXPECTED = 3;

/** 载入 core.mjs 的当前内容（内容寻址副本），保证 `/reload` 读到磁盘最新版本。 */
async function loadCore(): Promise<typeof CoreModule> {
  const runtime = runtimeCorePath();
  const mod = (await import(pathToFileURL(runtime).href)) as typeof CoreModule;
  const probe: any = mod;
  if (CORE_API_VERSION_EXPECTED !== probe.CORE_API_VERSION || typeof probe.detectConflicts !== "function") {
    throw new Error(
      `core.mjs 与扩展不匹配（期望 CORE_API_VERSION=${CORE_API_VERSION_EXPECTED}，实际 ${probe.CORE_API_VERSION}）：先重启 pi`,
    );
  }
  return mod;
}

const core = await loadCore();
const {
  auditSessions,
  cancelSwitchEnabled,
  checkpointConflict,
  claimAlive,
  claimPath,
  claimTtlMs,
  cleanConflicts,
  clearClaim,
  describeOthers,
  detectConflicts,
  electOwner,
  enabled,
  envValue,
  inspect,
  legacyHistory,
  listClaims,
  listConflicts,
  openWriters,
  ownerAlive,
  pruneStaleClaims,
  purgeLegacyHistory,
  readClaim,
  readOwner,
  refreshOwner,
  releaseOwner,
  repairTail,
  legacyShadowActivity,
  stateRoot,
  tryClaimOwner,
  writeClaim,
} = core;

const BEAT_MS = Number(envValue("BEAT_MS", 15_000));
const SCAN_MS = Number(envValue("SCAN_MS", 60_000));
const SCAN_MB = Number(envValue("SCAN_MB", 32));
const DEBUG = envValue("DEBUG", "0") === "1";
const DEBUG_LOG = envValue("DEBUG_LOG", "/tmp/pi-session-integrity-debug.log");
/** 软信号（空闲期增长/截短）要连续观察到几次才报（防 pi 自己的零散追加误报）。 */
const SOFT_STREAK = Number(envValue("SOFT_STREAK", 2));

type Level = "info" | "warning" | "error";

const fmtBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
};

export default function sessionGuard(pi: ExtensionAPI) {
  let sessionFile: string | null = null;
  let lastCtx: ExtensionContext | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let token: string | null = null;
  let startedAt: string | null = null;
  /** 上一次「我们知道文件该有多大」的读数（用于空闲期外来增长判定）。 */
  let baselineSize: number | null = null;
  let oursDirty = false;
  let softStreak = 0;
  let softReported = false;
  let lastProcScan = 0;
  let lastClaimPrune = 0;
  let lastScanAt = 0;
  /** 当前冲突批次的指纹：同一批 writer 只告警/落快照一次。 */
  let episode: string | null = null;
  let checkpoint: string | null = null;
  // ---- 0.5.0 主人指针：同一份会话只许一个 owner；抢不到的登记为 follower（不拦输入）
  let ownerToken: string | null = null;
  let amOwner = false;
  /** 已经就「谁是主人」提示过谁（只用于去重，避免每个心跳都弹一次）。 */
  let followerNotifiedFor: number | null = null;
  /** 最近一次选举结果（状态面板用）：false = 主人，true = follower。 */
  let lastRoleFollow = false;
  /**
   * follower 正在跑回合：这时它**真的会写**会话文件，claim 必须改登记成写者，
   * 否则主人那边会因为「跟随者不算写者」而漏掉告警（0.5.0 的诚实口径就靠这一条）。
   */
  let writingAsFollower = false;

  const dbg = (tag: string, detail = "") => {
    if (!DEBUG) return;
    try {
      fs.appendFileSync(
        DEBUG_LOG,
        `${new Date().toISOString()} pid=${process.pid} file=${sessionFile ?? "null"} ${tag} ${detail}\n`,
      );
    } catch {
      /* 排障日志不是关键路径 */
    }
  };

  const notify = (ctx: ExtensionContext | null, message: string, level: Level) => {
    if (!ctx) return;
    try {
      ctx.ui.notify(message, level);
    } catch {
      /* notify 不是关键路径 */
    }
  };

  const stopTimer = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  const claimNow = () => {
    if (!sessionFile || !token) return null;
    // 指针刷在 claim 之前：先确认「我还是主人」，claim 才敢报 owner
    if (amOwner && ownerToken) {
      const refreshed = refreshOwner(sessionFile, { token: ownerToken });
      if (!refreshed) {
        dbg("owner_lost", `token=${ownerToken}`);
        amOwner = false;
      }
    }
    try {
      const result = writeClaim(sessionFile, {
        token,
        startedAt: startedAt ?? undefined,
        cwd: process.cwd(),
        beatMs: BEAT_MS,
        // 只「挂着」= follower；一旦跑回合就是真写者（不许用 follower 标签压掉主人的告警）
        mode: amOwner || writingAsFollower ? "session" : "follower",
      });
      return result.claim;
    } catch (error) {
      dbg("claim_error", String(error));
      return null;
    }
  };

  /**
   * 选举一次：抢到指针 = owner；抢不到 = follower（登记一笔，让主人看得见谁在看）。
   * 只在角色变化时提示，心跳里不重复弹。
   */
  const ensureRole = (ctx: ExtensionContext | null, origin: string): "owner" | "follower" | null => {
    if (!sessionFile || !token) return null;
    if (amOwner && ownerToken) return "owner";
    let result: { ok: boolean; owner: any; adopted?: boolean; reason?: string };
    try {
      result = tryClaimOwner(
        sessionFile,
        { token: ownerToken ?? undefined, cwd: process.cwd(), pid: process.pid },
        { attempts: 3 },
      ) as typeof result;
    } catch (error) {
      dbg("owner_error", String(error));
      return amOwner ? "owner" : null;
    }
    if (result.ok) {
      ownerToken = result.owner.token;
      amOwner = true;
      lastRoleFollow = false;
      followerNotifiedFor = null;
      dbg("owner_claim", `${origin} pid=${process.pid} adopted=${Boolean(result.adopted)}`);
      if (result.adopted) {
        notify(ctx, "🛟 已接手这份会话（原主人心跳过期或已退出）：从现在起只有你在写它。", "info");
      }
      return "owner";
    }
    const heldBy = result.owner as { pid?: number; updatedAt?: string } | null;
    amOwner = false;
    lastRoleFollow = true;
    dbg("follower", `${origin} ownedBy=${heldBy?.pid ?? "?"} reason=${result.reason}`);
    if (heldBy?.pid && heldBy.pid !== followerNotifiedFor) {
      followerNotifiedFor = heldBy.pid;
      const age = heldBy.updatedAt ? Math.max(0, Math.round((Date.now() - Date.parse(heldBy.updatedAt)) / 1000)) : null;
      notify(
        ctx,
        `🛟 跟随者登记：这份会话的主人是指标 pid ${heldBy.pid}${age === null ? "" : `（心跳 ${age}s 前）`}。\n` +
          `本插件只登记、**不拦输入** —— 你在这里发的消息仍会写进同一个文件并与主人分叉。\n` +
          `把话交给主人（pi-mailbox / 只读跟随），或用 /session-integrity-fork 让位，才不会多出一条支。`,
        "warning",
      );
    }
    return "follower";
  };

  const dropClaim = () => {
    if (!sessionFile || !token) return;
    try {
      clearClaim(sessionFile, { token });
    } catch (error) {
      dbg("claim_clear_error", String(error));
    }
  };

  /** 硬信号命中时：一条告警 + 一个一次性分歧点快照（同一批 writer 只做一次）。 */
  const handleHardConflict = (ctx: ExtensionContext | null, detection: any, origin: string) => {
    const key = `${detection.others
      .map((row: any) => row.pid)
      .sort((a: number, b: number) => a - b)
      .join(",")}|${detection.reasons.slice().sort().join(",")}`;
    if (episode === key) return;
    episode = key;

    try {
      const shot = checkpointConflict(sessionFile as string, detection);
      checkpoint = shot?.path ?? null;
    } catch (error) {
      dbg("checkpoint_error", String(error));
      checkpoint = null;
    }

    const who = describeOthers(detection.others);
    const legacyNote = detection.legacy?.active
      ? `另一个仍在跑 0.3.0 的 pi 进程（旧影子 ${
          detection.legacy.ageMs === null ? "刚刚" : `${Math.round(detection.legacy.ageMs / 1000)}s 前`
        }同步过）`
      : "";
    const whoAll = [detection.others.length ? who : "", legacyNote].filter(Boolean).join("；") || "未知进程";
    const soft = detection.reasons.includes("fd") ? "（/proc: 有进程以写方式打开着它）" : "";
    notify(
      ctx,
      `🛟 检测到「多进程同写」风险${soft}：${whoAll} 也在用这份会话文件。\n` +
        `已留一个分歧点快照${checkpoint ? `（${checkpoint}）` : "（读不到文件，只记录事件）"}，不再复制任何历史。\n` +
        `要彻底避开双写，用 /session-integrity-fork 换到自己的新会话文件继续（当前文件留给对方）。`,
      "warning",
    );
    dbg("conflict", `${origin} pid=${detection.others.map((row: any) => row.pid).join(",")}`);
  };

  /**
   * 一轮检测：claim 心跳先刷新（让别的实例能看到我们），再看硬信号（claim / proc fd），
   * 最后看软信号（空闲期增长/截短，只报告）。
   */
  const scan = (ctx: ExtensionContext | null, origin: string, opts: { force?: boolean } = {}) => {
    if (!sessionFile || !enabled()) return null;
    // 每个心跳都先确认角色：主人刷指针；follower 发现指针过期就顺手接手（崩溃后的自动接管）
    ensureRole(ctx, origin);
    claimNow();
    if (!fs.existsSync(sessionFile)) return null;
    const now = Date.now();
    const wantProc = opts.force || now - lastProcScan >= SCAN_MS;

    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(sessionFile);
    } catch {
      stat = null;
    }
    // 软信号：我们没在写，文件却变了
    let growth = false;
    let truncated = false;
    if (stat && baselineSize !== null && !oursDirty) {
      if (stat.size > baselineSize) growth = true;
      else if (stat.size < baselineSize) truncated = true;
    }
    if (growth || truncated) {
      softStreak += 1;
      if (softStreak >= SOFT_STREAK && !softReported) {
        softReported = true;
        const delta = stat ? stat.size - (baselineSize ?? stat.size) : 0;
        notify(
          ctx,
          `🛟 我在空闲时这份会话文件${growth ? `又长了 ${fmtBytes(delta)}` : `被截短了 ${fmtBytes(-delta)}`}` +
            `（本人没在写）。可能是另一个不带本插件的进程在写，也可能只是 pi 自己的零散追加。\n` +
            `用 /session-integrity-check 看现场；确认是外部进程就用 /session-integrity-fork 让位。`,
          "warning",
        );
      }
    } else {
      softStreak = 0;
    }
    if (stat) baselineSize = stat.size;

    // 清掉「登记者进程确实已经不在」的 claim 残骸（强杀/崩溃留的），每 5 分钟一次。
    if (now - lastClaimPrune >= 5 * 60_000) {
      lastClaimPrune = now;
      try {
        const pruned = pruneStaleClaims({ selfPid: process.pid });
        if (pruned.removed) dbg("claim_prune", `removed=${pruned.removed}`);
      } catch (error) {
        dbg("claim_prune_error", String(error));
      }
    }

    const detection = detectConflicts(sessionFile, { scanProc: wantProc, legacyShadow: true, selfPid: process.pid });
    if (wantProc) lastProcScan = now;
    lastScanAt = now;
    dbg(
      "scan",
      `${origin} risk=${detection.risk} reasons=${detection.reasons.join(",")} others=${detection.others.length} proc=${wantProc} growth=${growth} truncated=${truncated}`,
    );

    if (detection.risk) handleHardConflict(ctx, detection, origin);
    else if (episode) {
      episode = null;
      checkpoint = null;
      notify(ctx, "🛟 多写风险解除：那份会话不再有别的活进程在写它。", "info");
    }
    return { detection, growth, truncated };
  };

  const startTimer = () => {
    stopTimer();
    if (!sessionFile || !enabled() || BEAT_MS <= 0) return;
    timer = setInterval(() => {
      scan(lastCtx, "timer");
    }, Math.max(1000, BEAT_MS));
    timer.unref?.();
  };

  const selfCheck = (ctx: ExtensionContext | null, origin: string) => {
    if (!sessionFile || !enabled()) return;
    if (!fs.existsSync(sessionFile)) {
      dbg("check", `${origin} no-file-yet`);
      return;
    }
    // 尾半行（上次进程被杀留下的）：先落证再截掉，阻止「半行 + 新 JSON 粘成垃圾行」。
    const info = inspect(sessionFile, { maxScanBytes: SCAN_MB * 1024 * 1024 });
    if (!info.missing && info.tailPartial && !info.tailFresh) {
      try {
        const repaired = repairTail(sessionFile);
        if (repaired.repaired) {
          notify(
            ctx,
            `🛟 会话尾行不完整（${repaired.removedBytes} 字节，通常是上次进程没写完）：已把孤儿字节存到 ${repaired.orphanPath} 并截到最后一个完整行。`,
            "info",
          );
        }
      } catch (error) {
        dbg("repair_error", String(error));
      }
    }

    scan(ctx, `check:${origin}`, { force: true });
  };

  pi.on("session_start", (event, ctx) => {
    lastCtx = ctx;
    sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    token = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    startedAt = new Date().toISOString();
    episode = null;
    checkpoint = null;
    softStreak = 0;
    softReported = false;
    oursDirty = false;
    lastProcScan = 0;
    lastClaimPrune = 0;
    // 新会话 = 重新选一次（旧指针可能还落在上一个会话文件上）
    ownerToken = null;
    amOwner = false;
    lastRoleFollow = false;
    writingAsFollower = false;
    followerNotifiedFor = null;
    stopTimer();
    baselineSize = sessionFile ? statSize(sessionFile) : null;
    if (!sessionFile || !enabled()) {
      dbg("start", `reason=${event.reason} no-file`);
      return;
    }
    // 先选主人（抢指针），再登记 claim + 检测：后来者从第一秒就知道自己是 follower。
    ensureRole(ctx, `start:${event.reason}`);
    selfCheck(ctx, `start:${event.reason}`);
    startTimer();
  });

  pi.on("agent_start", () => {
    oursDirty = true;
    if (!amOwner && sessionFile) {
      // 跟随者开跑了：立刻把自己改登记成写者（主人下一拍就会看到多写风险）
      writingAsFollower = true;
      claimNow();
    }
  });

  pi.on("agent_settled", (_event, ctx) => {
    lastCtx = ctx;
    oursDirty = false;
    writingAsFollower = false;
    if (!sessionFile) sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    baselineSize = sessionFile ? statSize(sessionFile) : null;
    scan(ctx, "settled");
  });

  pi.on("session_compact", (_event, ctx) => {
    lastCtx = ctx;
    baselineSize = sessionFile ? statSize(sessionFile) : null;
    scan(ctx, "compact");
  });

  // 切进一个正被别人写的会话 = 主动变成第二个 writer。除非显式关掉，这里直接拒绝并说清理由。
  pi.on("session_before_switch", (event, ctx) => {
    lastCtx = ctx;
    if (!enabled() || !event.targetSessionFile || !cancelSwitchEnabled()) return;
    const target = event.targetSessionFile;
    if (!fs.existsSync(target)) return;
    let detection;
    try {
      detection = detectConflicts(target, { scanProc: true, legacyShadow: true, selfPid: process.pid });
    } catch (error) {
      dbg("before_switch_error", String(error));
      return;
    }
    if (!detection.risk) {
      // 顺手清掉目标会话的失效 claim（进程已退出但文件还在），别让下次误判。
      try {
        const stale = readClaim(target);
        if (stale && !claimAlive(stale)) fs.rmSync(claimPath(target), { force: true });
      } catch {
        /* 清理不是关键路径 */
      }
      return;
    }
    notify(
      ctx,
      `🛟 拒绝切进这个会话：${describeOthers(detection.others)} 正在写它。\n` +
        `两个进程同时追加会把历史写成双叉。确认对方已经退出后再切，或临时用 PI_SESSION_INTEGRITY_CANCEL_SWITCH=off 关掉这道闸。`,
      "warning",
    );
    return { cancel: true };
  });

  pi.on("session_shutdown", (_event, _ctx) => {
    stopTimer();
    // 先让主人位置（否则死指针要等 TTL 才能被接手），再撤自己的 claim
    if (sessionFile && ownerToken) {
      try {
        releaseOwner(sessionFile, { token: ownerToken });
      } catch (error) {
        dbg("owner_release_error", String(error));
      }
    }
    dropClaim();
    sessionFile = null;
    token = null;
    ownerToken = null;
    amOwner = false;
    writingAsFollower = false;
    followerNotifiedFor = null;
  });

  // ---------------------------------------------------------------- 命令

  const statusText = (ctx: ExtensionContext): string => {
    const file = ctx.sessionManager.getSessionFile() ?? null;
    if (!file) return "🛟 ephemeral session（--no-session）：没有会话文件，也不会有多写风险。";
    if (!enabled()) return "🛟 已关闭（PI_SESSION_INTEGRITY_OFF=off）。";
    const claim = readClaim(file);
    const others = listClaims()
      .filter((row) => row.claim.sessionFile === file && row.alive)
      .map((row) => ({ pid: row.claim.pid, cmdline: "", ageMs: Date.now() - Date.parse(row.claim.updatedAt), source: "claim" }));
    const conflicts = listConflicts();
    const legacy = legacyHistory();
    const legacyActive = legacyShadowActivity(file);
    const roles = electOwner(file) as {
      owner: { pid: number; updatedAt?: string } | null;
      pointer: { pid: number; updatedAt?: string } | null;
      writers: Array<{ claim: { pid: number } }>;
      followers: Array<{ claim: { pid: number } }>;
    };
    const ownerRec = roles.owner ?? roles.pointer;
    const role = amOwner
      ? "owner（写者：持有本会话）"
      : lastRoleFollow
        ? "follower（只登记；本插件不拦输入）"
        : "未选主";
    const parts = [
      `🛟 会话写者守卫（不复制历史，只查「谁在写」）`,
      `文件：${file}`,
      `我的角色：${role}`,
      `会话主人：${
        ownerRec
          ? `pid ${ownerRec.pid}${roles.owner ? "（活）" : "（指针已过期，下一个进程可接管）"}`
          : "无（可接管）"
      }`,
      `跟随者：${roles.followers.length ? roles.followers.map((row) => `pid ${row.claim.pid}`).join("、") : "无"}`,
      `我的 claim：${claim ? `${claimPath(file)}（pid ${claim.pid}，心跳 ${Math.max(0, Math.round((Date.now() - Date.parse(claim.updatedAt)) / 1000))}s 前）` : "未登记"}`,
      `其他写者：${
        [
          others.length ? describeOthers(others) : "",
          legacyActive ? `旧版 0.3.0 进程（旧影子 ${Math.round((legacyActive.ageMs ?? 0) / 1000)}s 前同步过）` : "",
        ]
          .filter(Boolean)
          .join("；") || "无"
      }`,
      `本次冲突：${episode ? `进行中（快照 ${checkpoint ?? "无"}）` : "无"}`,
      `分歧点快照：${conflicts.sessions} 个会话 / ${conflicts.snapshots} 份 / ${fmtBytes(conflicts.bytes)}`,
      `旧影子库（0.3.0 遗留，本版本不再写）：${legacy.exists ? `${legacy.dirs} 个目录 / ${fmtBytes(legacy.bytes)}，用 /session-integrity-legacy purge 清` : "无"}`,
      `心跳 ${BEAT_MS}ms / claim TTL ${claimTtlMs({ beatMs: BEAT_MS })}ms / proc 扫描 ${SCAN_MS}ms`,
    ];
    return parts.join("\n");
  };

  const forkEscape = async (args: string, ctx: ExtensionCommandContext) => {
    const file = ctx.sessionManager.getSessionFile() ?? null;
    if (!file) return notify(ctx, "🛟 ephemeral session（--no-session）：没有会话文件可让位。", "info");
    if (!enabled()) return notify(ctx, "🛟 已关闭（PI_SESSION_INTEGRITY_OFF=off）。", "info");
    const detection = detectConflicts(file, { scanProc: true, legacyShadow: true, selfPid: process.pid });
    if (!detection.risk && !/\B--force\b/.test(` ${args} `)) {
      return notify(ctx, `🛟 现在没有别的活进程在写这份会话（${describeOthers(detection.others)}），不需要让位。要强制 fork 加 --force。`, "info");
    }
    const leaf = ctx.sessionManager.getLeafId();
    if (!leaf) return notify(ctx, "🛟 这个会话还没有可 fork 的条目（空会话）。", "info");
    await ctx.waitForIdle();
    const legacyWho = detection.legacy?.active ? "还有一个仍在跑 0.3.0 的 pi 进程" : "";
    const who = [detection.risk ? describeOthers(detection.others) : "", legacyWho].filter(Boolean).join("；") || "（--force）";
    notify(ctx, `🛟 让位：fork 到新会话文件继续，当前文件留给 ${who}。`, "info");
    const result = await ctx.fork(leaf, {
      position: "at",
      withSession: async (next) => {
        notify(next, "🛟 已在新会话文件里继续（旧文件没有停留的双写者）。", "info");
      },
    });
    if (result?.cancelled) {
      notify(ctx, "🛟 fork 被取消（另一个扩展拦住了），没有切换会话文件。", "warning");
    }
  };

  const commands: Array<{
    names: string[];
    description: string;
    handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  }> = [
    {
      names: ["session-integrity", "session-guard"],
      description: "查看会话写者守卫状态（claim / 其他写者 / 分歧点快照）",
      handler: async (_args, ctx) => notify(ctx, statusText(ctx), "info"),
    },
    {
      names: ["session-integrity-check", "session-guard-check"],
      description: "立即检测：claim 心跳 + /proc 写 fd + 空闲期增长/截短 + 会话文件体检",
      handler: async (_args, ctx) => {
        const file = ctx.sessionManager.getSessionFile() ?? null;
        if (!file) return notify(ctx, "🛟 当前会话不落盘（--no-session）。", "info");
        if (!enabled()) return notify(ctx, "🛟 已关闭（PI_SESSION_INTEGRITY_OFF=off）。", "info");
        const info = inspect(file, { maxScanBytes: SCAN_MB * 1024 * 1024 });
        const writers = openWriters(file);
        const claims = listClaims().filter((row) => row.claim.sessionFile === file && row.claim.pid !== process.pid);
        const mine = readClaim(file);
        const liveClaims = claims.filter((row) => row.alive);
        const result = scan(ctx, "manual", { force: true });
        notify(
          ctx,
          [
            `🛟 现场：${file}`,
            `文件：${info.missing ? "不见了" : `${fmtBytes(info.size ?? 0)} / ${info.lines ?? 0} 行；坏行 ${info.badLines ?? 0}，NUL 行 ${info.nulLines ?? 0}，尾行${info.tailPartial ? (info.tailFresh ? "不完整（刚被写，可能是活进程）" : "不完整") : "完整"}（最后写入 ${Math.round((info.lastWriteMs ?? 0) / 1000)}s 前）`}`,
            `我的 claim：${mine ? `pid ${mine.pid}，心跳 ${Math.round((Date.now() - Date.parse(mine.updatedAt)) / 1000)}s 前` : "未登记"}`,
            `claim 冲突：${liveClaims.length ? describeOthers(liveClaims.map((row) => ({ pid: row.claim.pid, cmdline: "", ageMs: Date.now() - Date.parse(row.claim.updatedAt), source: "claim" }))) : "无"}（另有过期 claim ${claims.length - liveClaims.length} 个）`,
            `/proc 写 fd：${writers.length ? writers.map((row) => `pid ${row.pid}${row.cmdline ? ` \`${row.cmdline}\`` : ""}（fd ${row.fd}）`).join("；") : "无"}`,
            `空闲期观察：${result?.growth ? "文件变长了" : result?.truncated ? "文件被截短了" : "无异常"}`,
            `旧版（0.3.0）进程：${
              result?.detection.legacy?.active
                ? `刚同步过旧影子（${Math.round((result.detection.legacy.ageMs ?? 0) / 1000)}s 前）⇒ 它很可能正在写这份会话`
                : "无活动"
            }`,
            `结论：${result?.detection.risk ? "有活进程在同写这份文件（硬信号）" : "当前没有硬信号；软信号只作参考"}`,
          ].join("\n"),
          result?.detection.risk ? "warning" : "info",
        );
      },
    },
    {
      names: ["session-integrity-fork", "session-guard-fork"],
      description: "让位：fork 到自己的新会话文件继续（不复制历史到影子，只是换写目标）",
      handler: async (args, ctx) => {
        await forkEscape(args, ctx);
      },
    },
    {
      names: ["session-integrity-conflicts", "session-guard-conflicts"],
      description: "盘点多写冲突留下的分歧点快照（默认只报告）",
      handler: async (args, ctx) => {
        const keepDays = /--older-than=(\d+)/.exec(args)?.[1];
        const write = /\B--clean\b/.test(` ${args} `);
        const report: any = write
          ? cleanConflicts({ olderThanDays: keepDays ? Number(keepDays) : 14, write: true })
          : listConflicts();
        const lines = report.rows.slice(0, 8).map((row: any) => {
          const at = row.at ? row.at.slice(0, 19).replace("T", " ") : "时间未知";
          const who = row.others?.length ? describeOthers(row.others) : "未知写者";
          return `  · ${at} — ${row.snapshots} 份 / ${fmtBytes(row.size)} — ${who}${row.sessionFile ? ` — ${row.sessionFile}` : ""}`;
        });
        if (report.rows.length > 8) lines.push(`  … 另有 ${report.rows.length - 8} 个`);
        const removed = "removed" in report ? `\n清理：删了 ${report.removed} 个目录（${fmtBytes(report.removedBytes)}），阈值 ${report.olderThanDays} 天` : "";
        notify(
          ctx,
          `🛟 分歧点快照：${report.sessions} 个会话 / ${report.snapshots} 份 / ${fmtBytes(report.bytes)}\n${report.rows.length ? lines.join("\n") : "  （还没有冲突记录）"}${removed}\n目录：${report.root}`,
          "info",
        );
      },
    },
    {
      names: ["session-integrity-legacy", "session-guard-legacy"],
      description: "盘点/清理 0.3.0 遗留的影子库（session-history）",
      handler: async (args, ctx) => {
        const purge = /\Bpurge\b/.test(` ${args} `);
        if (!purge) {
          const legacy = legacyHistory();
          if (!legacy.exists) return notify(ctx, "🛟 没有旧影子库（session-history 不存在）。", "info");
          return notify(
            ctx,
            `🛟 旧影子库（0.3.0 遗留，本版本不再写）：${legacy.dirs} 个目录 / ${fmtBytes(legacy.bytes)}\n${legacy.root}\n确认不再需要后：/session-integrity-legacy purge（不可恢复）。`,
            "info",
          );
        }
        const result: any = purgeLegacyHistory({ write: true });
        notify(
          ctx,
          result.removed
            ? `🛟 已删除旧影子库：${result.dirs} 个目录 / ${fmtBytes(result.bytes)}（${result.root}）。`
            : `🛟 删除失败：${result.error ?? "未知原因"}${result.exists ? `（${result.root} 仍在，${fmtBytes(result.bytes)}）` : ""}`,
          result.removed ? "info" : "error",
        );
      },
    },
  ];

  for (const command of commands) {
    for (const name of command.names) {
      pi.registerCommand(name, { description: command.description, handler: command.handler });
    }
  }

  // 离线审计：`/session-integrity-audit` 保留为「只读扫全库找坏行」，不再对应任何恢复副本。
  const auditHandler = async (_args: string, ctx: ExtensionCommandContext) => {
    notify(ctx, "🛟 正在扫描会话库（只读，大库要几秒）…", "info");
    const report = auditSessions({});
    const lines = report.rows
      .slice(0, 8)
      .map(
        (row) =>
          `  · ${row.file.split("/").slice(-1)[0]} — NUL ${row.nulLines} / 坏行 ${row.badLines}${row.writing ? " / 正在写" : row.tailPartial ? " / 尾半行" : ""}`,
      );
    if (report.rows.length > 8) lines.push(`  … 另有 ${report.rows.length - 8} 个`);
    notify(
      ctx,
      `🛟 扫描 ${report.scanned} 个会话：坏行 ${report.damaged}，正在写 ${report.writing}。${
        lines.length ? `\n${lines.join("\n")}` : ""
      }\n（本版本不做历史副本：这些只报告，不再有「从影子恢复」这条路。）`,
      report.damaged ? "warning" : "info",
    );
  };
  for (const name of ["session-integrity-audit", "session-guard-audit"]) {
    pi.registerCommand(name, { description: "只读扫会话库，列出坏行/尾半行（没有恢复副本）", handler: auditHandler });
  }
}

function statSize(file: string): number | null {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}
