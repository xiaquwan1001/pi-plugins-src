/** pi-auto-boot/contract 类型声明（手写，与 src/contract.mjs 同步）。 */
export declare const BOOT_INBOX_MAX_BYTES: 262144;
export declare const BOOT_INBOX_STALE_MS: 86400000;
export declare class HttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string);
}
export interface BootInboxEntryView {
  path: string;
  exists: boolean;
  content: string | null;
  bytes: number | null;
  mtime: string | null;
  mtimeMs: number | null;
  tooLarge: boolean;
  readError: string | null;
}
export type BootInboxStateName = "pending" | "stale" | "consumed" | "none" | "unknown";
export interface BootInboxView extends BootInboxEntryView {
  state: BootInboxStateName;
  stale: boolean;
  ageMs: number | null;
  willInject: boolean;
  reason: string | null;
}
export interface BootPointersView {
  path: string;
  exists: boolean;
  content: string | null;
  bytes: number | null;
  mtime: string | null;
  readOnly: true;
  tooLarge: boolean;
  readError: string | null;
}
export interface BootConsumptionView {
  mapped: boolean;
  dir: string | null;
  archiveCount: number | null;
  latestArchive: string | null;
  latestConsumedAt: string | null;
  reason: string | null;
}
export interface BootInboxState {
  ok: true;
  cwd: string;
  bootDir: string;
  inbox: BootInboxView;
  pointers: BootPointersView;
  consumption: BootConsumptionView;
}
export interface BootInboxSaveResult extends BootInboxState {
  saved: true;
  changed: boolean;
  backup: string | null;
}
export declare function resolveConfigDir(env?: NodeJS.ProcessEnv): string;
export declare function readBootInbox(opts?: {
  rawCwd: string;
  knownCwds?: string[];
  autoStateRoot?: string | null;
}): Promise<BootInboxState>;
export declare function saveBootInbox(opts?: {
  rawCwd: string;
  knownCwds?: string[];
  body: { content: string };
  autoStateRoot?: string | null;
}): Promise<BootInboxSaveResult>;
