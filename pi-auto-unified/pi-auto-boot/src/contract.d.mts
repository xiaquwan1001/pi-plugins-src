/** pi-auto-boot/contract 类型声明（手写，与 src/contract.mjs 同步）。 */
export declare const BOOT_LIST_MAX_BYTES: 65536;
export declare const BOOT_SESSIONS_MAX_BYTES: 262144;
export declare const BOOT_INBOX_MAX_BYTES: 262144;
export declare const BOOT_INBOX_STALE_MS: 86400000;
export declare class HttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string);
}
export interface BootEntryView {
  path: string;
  exists: boolean;
  content: string | null;
  bytes: number | null;
  mtime: string | null;
  tooLarge: boolean;
  readError: string | null;
  readOnly?: boolean;
}
export interface BootValidationIssue { file: string | null; line: number | null; message: string; alias?: string; }
export interface BootValidation {
  available: boolean;
  ok: boolean | null;
  errors: BootValidationIssue[];
  warnings: BootValidationIssue[];
  sessions: Array<Record<string, unknown>>;
  exitCode: number | null;
  validator: { command: string; argv: string[]; timedOut: boolean };
  error: { code: string; message: string } | null;
}
export declare function resolveConfigDir(env?: NodeJS.ProcessEnv): string;
export declare function readBootSessionsCwds(opts?: { configDir?: string }): string[];
export declare function validateBootList(opts?: {
  configDir?: string;
  listContent?: string;
  aliasesContent?: string;
  listPath?: string;
  aliasesPath?: string;
}): Promise<BootValidation>;
export declare function readBootList(opts?: { configDir?: string }): Promise<{
  ok: true;
  dir: string;
  files: { list: BootEntryView; aliases: BootEntryView; sessions: BootEntryView };
  validation: BootValidation;
}>;
export declare function saveBootList(opts?: {
  configDir?: string;
  body: { listContent?: string; aliasesContent?: string; validateOnly?: boolean };
}): Promise<Record<string, unknown>>;
export declare function readBootInbox(opts?: {
  rawCwd: string;
  knownCwds?: string[];
  autoStateRoot?: string | null;
}): Promise<Record<string, unknown>>;
export declare function saveBootInbox(opts?: {
  rawCwd: string;
  knownCwds?: string[];
  body: { content: string };
  autoStateRoot?: string | null;
}): Promise<Record<string, unknown>>;
