export function once(ms: number, fn: () => void): ReturnType<typeof setTimeout>;
export function every(intervalMs: number, fn: () => void): ReturnType<typeof setInterval>;
export function cancel(handle: unknown): void;
export function unref(handle: unknown): void;
export function guard(fn: () => void): void;
