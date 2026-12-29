/**
 * `src/service.mjs` 的类型声明（手写；改签名时与实现一起改）。
 * 供 pi-last-report extension 与 pi-taskboard 等跨包调用方共用 `pi-last-report/service`。
 */

/** `readLastReport()` 选项（与 last_report 工具参数 + 调用方身份字段同形）。 */
export type ReadLastReportInput = {
  session?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  ownSessionId?: string;
  ownSessionFile?: string;
  excludeSessionIds?: string[];
  excludeFiles?: string[];
  pick?: number;
  maxBytes?: number;
  truncate?: "head" | "tail";
  strict?: boolean;
  allowDegraded?: boolean;
};

/** 失败结果：`reason` 是稳定错误码（invalid_params/self_session/session_ambiguous/...）。 */
export type ReadLastReportFailure = {
  ok: false;
  reason: string;
  message: string;
  candidates?: string[];
  sessionId?: string;
  sessionFile?: string;
  badLines?: number;
  tailMayBeIncomplete?: boolean;
  tailSignals?: string[];
  warnings?: string[];
  compactionAt?: string | null;
  staleAfterCompaction?: boolean;
  skippedTail?: number;
};

/** 成功结果：`text` 是展示正文（含 warnings/hint），`reportText` 是截断后的纯正文。 */
export type ReadLastReportSuccess = {
  ok: true;
  text: string;
  reportText: string;
  /** 原始汇报正文（截断前）的 UTF-8 字节数。 */
  textBytes: number;
  truncated: boolean;
  truncatedBytes: number;
  sessionId: string;
  sessionFile: string;
  badLines: number;
  tailMayBeIncomplete: boolean;
  tailSignals: string[];
  warnings: string[];
  entryId: string | null;
  timestamp: string | null;
  model: string | null;
  provider: string | null;
  stopReason: string | null;
  turnIndex: number;
  truncatedStop: boolean;
  staleAfterCompaction: boolean;
  compactionAt: string | null;
  skippedTail: number;
  skippedStopReasons: (string | null)[];
  degraded: boolean;
};

/** `readLastReport()` 结果（成功与失败共用判别字段 `ok`）。 */
export type ReadLastReportResult = ReadLastReportSuccess | ReadLastReportFailure;

/** 只读地读取其他会话的最后一条正式汇报；不启动 pi、不写盘、不发通知。 */
export function readLastReport(input?: ReadLastReportInput): ReadLastReportResult;
