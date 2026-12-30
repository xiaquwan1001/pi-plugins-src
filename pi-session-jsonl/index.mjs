/**
 * pi-session-jsonl —— pi 会话 JSONL 只读解析层的唯一实现（纯 `.mjs` + 手写 `index.d.mts`）。
 *
 * 零 runtime 依赖、零 `@earendil-works/*` / `pi-plugin-kit` import：只用 Node 内置模块，
 * 不读 env 决定行为（env 由调用方解析成参数传入），不写盘、不建目录、不发网络、不碰 owner/claim/锁。
 * 只含「读会话 JSONL 需要什么」的通用原语；「最后一条正式汇报」的业务选择策略留在 `pi-last-report`，
 * 写路径/修复/冲突快照/单写者防护留在 `pi-session-integrity`。
 */
import fs from "node:fs";
import path, { isAbsolute } from "node:path";
import readline from "node:readline";
import { StringDecoder } from "node:string_decoder";
import zlib from "node:zlib";

/** 会话 JSONL 只读库对外接口版本（破坏性变更必须抬这个常量）。 */
export const SESSION_JSONL_API_VERSION = 1;

/** 会话文件扩展名（`.jsonl` / `.jsonl.gz`；本库只读，不写）。 */
export const SESSION_FILE_RE = /\.jsonl(?:\.gz)?$/i;

/** 会话头发现的最大单行扫描字节（与 pi session-manager 一致：1 MiB）。 */
export const MAX_SESSION_HEADER_SCAN_BYTES = 1024 * 1024;

/** 尾窗默认字节数（1 MiB）。 */
export const DEFAULT_TAIL_WINDOW_BYTES = 1024 * 1024;

// ---------------------------------------------------------------- 纯文本 / 行解析

/**
 * 解析会话 JSONL 文本（也用于 gunzip 后的文本）。
 * 坏行/尾半行跳过并计数 `badLines`，不抛；最后一条非空行坏掉时标 `incompleteTail`。
 * `opts.salvage === true` 时额外用 `salvageLine()` 统计坏行里可救出后面完整条目的数量（`salvageable`）。
 *
 * @param {string} text
 * @param {{salvage?: boolean}} [opts]
 * @returns {{entries: any[], badLines: number, incompleteTail: boolean, salvageable?: number}}
 */
export function parseEntries(text, opts = {}) {
  const entries = [];
  let badLines = 0;
  let incompleteTail = false;
  const countSalvageable = opts.salvage === true;
  let salvageable = 0;
  const lines = String(text ?? "").split("\n");
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      badLines += 1;
      incompleteTail = true;
      if (countSalvageable && salvageLine(line)) salvageable += 1;
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      badLines += 1;
      incompleteTail = true;
      if (countSalvageable && salvageLine(line)) salvageable += 1;
      continue;
    }
    incompleteTail = false;
    entries.push(parsed);
  }
  const result = { entries, badLines, incompleteTail };
  if (countSalvageable) result.salvageable = salvageable;
  return result;
}

/**
 * 粘连行抢救：崩溃留下的半行会被下一次追加粘成一行，例如
 *   `{"type":"message","id":"half","mess{"type":"thinking_level_change",...}`
 * 半行本身永远补不回来，但**被粘在它后面的那条完整条目**是可救的。
 * 返回可救的条目（优先取最靠后、能解析且带 type 的切点），救不了返回 null。纯函数，无副作用。
 *
 * @param {string} line
 * @returns {any | null}
 */
export function salvageLine(line) {
  if (!line || !line.includes('{"type"')) return null;
  let best = null;
  for (let i = line.indexOf('{"type"'); i !== -1; i = line.indexOf('{"type"', i + 1)) {
    if (i === 0) continue;
    const tail = line.slice(i);
    try {
      const entry = JSON.parse(tail);
      if (entry && typeof entry === "object" && typeof entry.type === "string") best = entry;
    } catch {
      /* 这个切点不行，继续往后试 */
    }
  }
  return best;
}

/**
 * 从 message.content 提取正文：`string` 原样返回；`text` 块按行拼接；非文本块忽略。
 * @param {unknown} content
 * @returns {string}
 */
export function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

/**
 * 从 message 对象提取正文（等价 `textOfContent(message?.content)`）。
 * @param {{content?: unknown} | null | undefined} message
 * @returns {string}
 */
export function extractMessageText(message) {
  return textOfContent(message?.content);
}

/**
 * 按 UTF-8 字节边界截断正文（不切断多字节字符）。
 *
 * @param {string} text
 * @param {number} maxBytes 0 = 不限
 * @param {"head"|"tail"} [mode]
 * @returns {{text: string, truncated: boolean, dropped: number}}
 */
export function truncateUtf8(text, maxBytes, mode = "head") {
  const source = String(text ?? "");
  if (!maxBytes || maxBytes <= 0) return { text: source, truncated: false, dropped: 0 };
  const buf = Buffer.from(source, "utf8");
  if (buf.length <= maxBytes) return { text: source, truncated: false, dropped: 0 };
  if (mode === "tail") {
    let start = buf.length - maxBytes;
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
    const kept = buf.subarray(start).toString("utf8");
    const dropped = start;
    return { text: `…[truncated ${dropped} bytes]\n${kept}`, truncated: true, dropped };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  const kept = buf.subarray(0, end).toString("utf8");
  const dropped = buf.length - end;
  return { text: `${kept}\n…[truncated ${dropped} bytes]`, truncated: true, dropped };
}

// ---------------------------------------------------------------- 只读文件小工具

/**
 * 读文件字节区间 `[start, end)`；`end <= start` 返回空 Buffer。只读。
 * @param {string} file
 * @param {number} start
 * @param {number} end
 * @returns {Buffer}
 */
export function readRange(file, start, end) {
  if (end <= start) return Buffer.alloc(0);
  const length = end - start;
  const buf = Buffer.allocUnsafe(length);
  const fd = fs.openSync(file, "r");
  try {
    let off = 0;
    while (off < length) {
      const got = fs.readSync(fd, buf, off, length - off, start + off);
      if (got === 0) break;
      off += got;
    }
    return off === length ? buf : buf.subarray(0, off);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 文件里最后一个 `\n` 的绝对偏移（从尾部倒着按窗口扫）。没有返回 -1。
 * @param {string} file
 * @param {number} [tailWindowBytes]
 * @returns {number}
 */
export function lastNewlineOffset(file, tailWindowBytes = DEFAULT_TAIL_WINDOW_BYTES) {
  const windowBytes =
    Number.isFinite(tailWindowBytes) && tailWindowBytes > 0 ? Math.floor(tailWindowBytes) : DEFAULT_TAIL_WINDOW_BYTES;
  const size = fs.statSync(file).size;
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - windowBytes);
    const buf = readRange(file, start, end);
    const nl = buf.lastIndexOf(10);
    if (nl >= 0) return start + nl;
    end = start;
  }
  return -1;
}

// ---------------------------------------------------------------- header 与文件读取

/**
 * 只读读一份会话文件（透明支持 `.jsonl.gz`）。
 * 默认要求首行是 `type: "session"` 头（`opts.requireHeader === false` 可放宽）；
 * 读失败/解压失败/头非法都会 throw。
 *
 * @param {string} file
 * @param {{gunzip?: boolean, requireHeader?: boolean}} [opts]
 * @returns {{entries: any[], badLines: number, incompleteTail: boolean}}
 */
export function readSessionEntries(file, opts = {}) {
  const raw = fs.readFileSync(file);
  const useGunzip = opts.gunzip !== false && /\.gz$/i.test(file);
  const text = useGunzip ? zlib.gunzipSync(raw).toString("utf8") : raw.toString("utf8");
  const parsed = parseEntries(text);
  if (opts.requireHeader !== false && (parsed.entries.length === 0 || parsed.entries[0]?.type !== "session")) {
    throw new Error(`invalid session header: ${file}`);
  }
  return parsed;
}

function withTrailingNewlineCheck(filePath, fileSize, result) {
  if (result.status !== "header") return result;
  let hasTrailingNewline = false;
  if (fileSize > 0) {
    const fd = fs.openSync(filePath, "r");
    try {
      const b = Buffer.allocUnsafe(1);
      if (fs.readSync(fd, b, 0, 1, fileSize - 1) === 1) {
        hasTrailingNewline = b[0] === 0x0a;
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  result.hasTrailingNewline = hasTrailingNewline;
  return result;
}

/**
 * 只读 header 发现（镜像 pi session-manager.ts 语义）：
 *   - 扫描上限 `MAX_SESSION_HEADER_SCAN_BYTES`（1 MiB，按当前候选行计）
 *   - 跳过空行/坏行，取第一条可解析 entry；只有 `type === "session" && typeof id === "string"` 才算 header
 *   - 返回 `{status, header, fileSize, ...offsets/rawLine}`；状态词表 `header | empty-file | unparsable-header | header-scan-limit`
 *
 * @param {string} filePath
 * @param {{maxScanBytes?: number, readChunkBytes?: number}} [opts]
 */
export function discoverHeader(filePath, opts = {}) {
  const stats = fs.statSync(filePath);
  if (stats.size === 0) {
    return { status: "empty-file", fileSize: 0, header: null };
  }
  const scanLimitBytes =
    Number.isFinite(opts.maxScanBytes) && opts.maxScanBytes > 0 ? Math.floor(opts.maxScanBytes) : MAX_SESSION_HEADER_SCAN_BYTES;
  const readChunkBytes =
    Number.isFinite(opts.readChunkBytes) && opts.readChunkBytes > 0 ? Math.floor(opts.readChunkBytes) : 4096;

  const fd = fs.openSync(filePath, "r");
  try {
    let scannedBytes = 0;
    let lineStart = 0;
    let lineParts = [];
    const chunk = Buffer.allocUnsafe(readChunkBytes);

    const processLine = (lineBuf, startOffset, hadNewline) => {
      const text = lineBuf.toString("utf8");
      if (!text.trim()) return null;
      let entry;
      try {
        entry = JSON.parse(text);
      } catch {
        return null;
      }
      // Mirror upstream parseSessionEntryLine: falsy parse results are skipped.
      if (!entry) return null;
      const lineEnd = startOffset + lineBuf.length;
      if (
        typeof entry !== "object" ||
        entry === null ||
        entry.type !== "session" ||
        typeof entry.id !== "string"
      ) {
        return {
          status: "unparsable-header",
          fileSize: stats.size,
          header: null,
          lineStart: startOffset,
          lineEnd,
          rawLine: Buffer.from(lineBuf),
        };
      }
      return {
        status: "header",
        header: entry,
        fileSize: stats.size,
        lineStart: startOffset,
        lineEnd,
        terminatorEnd: hadNewline ? lineEnd + 1 : lineEnd,
        hadNewline,
        rawLine: Buffer.from(lineBuf),
      };
    };

    while (true) {
      // The scan limit bounds the current candidate line (skipped
      // blank/malformed lines end their own line budget).
      const lineLimitEnd = lineStart + scanLimitBytes;
      if (scannedBytes >= lineLimitEnd) {
        // Probe for EOF/newline so a header line that is exactly the limit (with or
        // without a trailing newline) is still accepted, while any additional
        // header byte exceeds the bounded scan.
        const probe = Buffer.allocUnsafe(1);
        const probeRead = fs.readSync(fd, probe, 0, 1, null);
        if (probeRead === 0) {
          if (lineParts.length > 0) {
            const lineBuf = Buffer.concat(lineParts);
            const result = processLine(lineBuf, lineStart, false);
            if (result) return withTrailingNewlineCheck(filePath, stats.size, result);
          }
          return { status: "unparsable-header", fileSize: stats.size, header: null };
        }
        if (probe[0] === 0x0a) {
          const lineBuf = lineParts.length > 0 ? Buffer.concat(lineParts) : Buffer.alloc(0);
          const result = processLine(lineBuf, lineStart, true);
          if (result) return withTrailingNewlineCheck(filePath, stats.size, result);
          // Skipped blank/malformed line ended at the limit; continue with the next line.
          scannedBytes += 1;
          lineStart += lineBuf.length + 1;
          lineParts = [];
          continue;
        }
        return { status: "header-scan-limit", fileSize: stats.size, header: null };
      }

      const toRead = Math.min(chunk.length, lineLimitEnd - scannedBytes);
      const bytesRead = fs.readSync(fd, chunk, 0, toRead, null);
      if (bytesRead === 0) {
        if (lineParts.length > 0) {
          const lineBuf = Buffer.concat(lineParts);
          const result = processLine(lineBuf, lineStart, false);
          if (result) return withTrailingNewlineCheck(filePath, stats.size, result);
        }
        return { status: "unparsable-header", fileSize: stats.size, header: null };
      }
      const chunkStart = scannedBytes;
      scannedBytes += bytesRead;
      const buf = chunk.subarray(0, bytesRead);
      let segStart = 0;
      for (let i = 0; i < buf.length; i++) {
        if (buf[i] === 0x0a) {
          // Copy: chunk is reused by the next readSync, so subarray views into it
          // cannot survive across chunks.
          const part = Buffer.from(buf.subarray(segStart, i));
          lineParts.push(part);
          const lineBuf = lineParts.length === 1 ? part : Buffer.concat(lineParts);
          const result = processLine(lineBuf, lineStart, true);
          if (result) return withTrailingNewlineCheck(filePath, stats.size, result);
          lineStart = chunkStart + i + 1;
          lineParts = [];
          segStart = i + 1;
        }
      }
      if (segStart < buf.length) {
        lineParts.push(Buffer.from(buf.subarray(segStart)));
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

function isWsByte(c) {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}

function scanStringEnd(s, quoteIndex) {
  let i = quoteIndex + 1;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === '"') return i + 1;
    i++;
  }
  return -1;
}

function scanValueEnd(s, i) {
  const c = s[i];
  if (c === '"') return scanStringEnd(s, i);
  if (c === "{" || c === "[") {
    const open = c;
    const close = c === "{" ? "}" : "]";
    let depth = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '"') {
        const end = scanStringEnd(s, i);
        if (end === -1) return -1;
        i = end;
        continue;
      }
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    return -1;
  }
  while (i < s.length && !isWsByte(s.charCodeAt(i)) && s[i] !== "," && s[i] !== "}" && s[i] !== "]") {
    i++;
  }
  return i;
}

/**
 * 扫描 header 行顶层对象的字节区间（只读）：定位 `cwd` / `parentSession` 的值区间；
 * 重复键或转义键名标 ambiguous（不猜）。不是顶层 JSON 对象返回 null。
 *
 * @param {Buffer} lineBuf
 * @returns {{fields: Record<string, any>, ambiguous: boolean, ambiguousKeys: string[]} | null}
 */
export function scanTopLevelKeys(lineBuf) {
  const s = lineBuf.toString("latin1");
  let i = 0;
  const n = s.length;
  const skipWs = () => {
    while (i < n && isWsByte(s.charCodeAt(i))) i++;
  };
  skipWs();
  if (s[i] !== "{") return null;
  i++;
  const fields = {
    cwd: { present: false, duplicates: 0, escaped: false, valueStart: -1, valueEnd: -1, rawValue: null },
    parentSession: { present: false, duplicates: 0, escaped: false, valueStart: -1, valueEnd: -1, rawValue: null },
  };
  const ambiguousKeys = [];
  skipWs();
  if (s[i] === "}") {
    return { fields, ambiguous: false, ambiguousKeys };
  }
  while (i < n) {
    skipWs();
    if (s[i] === "}") break;
    if (s[i] !== '"') return null;
    const keyStart = i;
    const keyEnd = scanStringEnd(s, i);
    if (keyEnd === -1) return null;
    const rawKeyText = lineBuf.subarray(keyStart, keyEnd).toString("utf8");
    let decodedKey;
    try {
      decodedKey = JSON.parse(rawKeyText);
    } catch {
      return null;
    }
    i = keyEnd;
    skipWs();
    if (s[i] !== ":") return null;
    i++;
    skipWs();
    const valueStart = i;
    const valueEnd = scanValueEnd(s, i);
    if (valueEnd === -1 || valueEnd <= valueStart) return null;
    const rawValue = lineBuf.subarray(valueStart, valueEnd);
    i = valueEnd;

    if (decodedKey === "cwd" || decodedKey === "parentSession") {
      const field = fields[decodedKey];
      const directLiteral = rawKeyText === `"${decodedKey}"`;
      if (!directLiteral) {
        field.escaped = true;
        ambiguousKeys.push(`${decodedKey}:escaped-key`);
      }
      if (field.present) {
        field.duplicates += 1;
        ambiguousKeys.push(`${decodedKey}:duplicate-key`);
      } else {
        field.present = true;
        field.valueStart = valueStart;
        field.valueEnd = valueEnd;
        field.rawValue = rawValue;
      }
    }

    skipWs();
    if (s[i] === ",") {
      i++;
      continue;
    }
    if (s[i] === "}") break;
    return null;
  }
  return { fields, ambiguous: ambiguousKeys.length > 0, ambiguousKeys };
}

/**
 * 把 `scanTopLevelKeys` 的字段原始字节解析成字符串；非字符串/缺失/坏 JSON 返回 `{ok:false}`。
 * @param {{present?: boolean, rawValue?: Buffer | null} | null | undefined} field
 * @returns {{ok: boolean, value: string | undefined}}
 */
export function rawJsonValueToString(field) {
  if (!field || !field.present || !field.rawValue) return { ok: false, value: undefined };
  try {
    const parsed = JSON.parse(field.rawValue.toString("utf8"));
    if (typeof parsed !== "string") return { ok: false, value: undefined };
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, value: undefined };
  }
}

/**
 * 只读 header 摘要（不含哈希）：header 发现 + 顶层键扫描。
 * `headerCwd` 只接受非空绝对路径（相对/空串不猜）；`cwdIsString` 表示该项有效。
 *
 * @param {string} filePath
 * @param {{maxScanBytes?: number, readChunkBytes?: number}} [opts]
 */
export function analyzeHeaderFileBasic(filePath, opts = {}) {
  const discovered = discoverHeader(filePath, opts);
  if (discovered.status !== "header") return discovered;
  const scan = scanTopLevelKeys(discovered.rawLine);
  if (!scan) {
    return { ...discovered, status: "unparsable-header", header: null };
  }
  const cwdField = scan.fields.cwd;
  let headerCwd = undefined;
  let cwdIsString = false;
  if (cwdField.present) {
    const parsed = rawJsonValueToString(cwdField);
    // A session cwd must be a non-empty absolute path. Relative/empty values would otherwise
    // resolve against the current process cwd and could silently select the wrong session.
    cwdIsString = parsed.ok && typeof parsed.value === "string" && parsed.value.length > 0 && isAbsolute(parsed.value);
    if (cwdIsString) headerCwd = parsed.value;
  }
  const parentParsed = rawJsonValueToString(scan.fields.parentSession);
  const stats = fs.statSync(filePath);
  return {
    ...discovered,
    scan,
    keyAmbiguous: scan.ambiguous,
    ambiguousKeys: scan.ambiguousKeys,
    headerCwd,
    cwdIsString,
    missingHeaderCwd: !cwdIsString,
    parentSession: parentParsed.ok ? parentParsed.value : null,
    version: typeof discovered.header.version === "number" ? discovered.header.version : null,
    sessionId: discovered.header.id,
    sourceSize: stats.size,
    sourceMtimeMs: Math.round(stats.mtimeMs),
  };
}

/**
 * 流式统计 `startOffset` 之后的尾段：坏行数、是否有 torn tail（末尾半行）、是否有尾字节。
 * 用 `StringDecoder` 按 chunk 正确跨 UTF-8 边界；只读。
 *
 * @param {string} file
 * @param {number} [startOffset]
 * @param {{chunkBytes?: number}} [opts]
 * @returns {{malformed: number, tornTail: boolean, hasTailBytes: boolean}}
 */
export function scanTailLines(file, startOffset = 0, opts = {}) {
  if (startOffset && typeof startOffset === "object") {
    opts = startOffset;
    startOffset = 0;
  }
  const chunkBytes =
    Number.isFinite(opts.chunkBytes) && opts.chunkBytes > 0 ? Math.floor(opts.chunkBytes) : 256 * 1024;
  const start = Number.isFinite(startOffset) && startOffset > 0 ? Math.floor(startOffset) : 0;
  let malformed = 0;
  let tornTail = false;
  let hasTailBytes = false;
  try {
    const stats = fs.statSync(file);
    if (start >= stats.size) return { malformed: 0, tornTail: false, hasTailBytes: false };
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.allocUnsafe(chunkBytes);
      const decoder = new StringDecoder("utf8");
      let pending = "";
      let pos = start;
      while (pos < stats.size) {
        const toRead = Math.min(buf.length, stats.size - pos);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, pos);
        if (bytesRead === 0) break;
        pos += bytesRead;
        const text = pending + decoder.write(buf.subarray(0, bytesRead));
        const lines = text.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          hasTailBytes = true;
          if (!line.trim()) continue;
          try {
            JSON.parse(line);
          } catch {
            malformed += 1;
          }
        }
      }
      pending += decoder.end();
      if (pending.length > 0) {
        hasTailBytes = true;
        if (pending.trim()) {
          try {
            JSON.parse(pending);
          } catch {
            malformed += 1;
            tornTail = true;
          }
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // ignore unreadable tail (caller sees empty stats)
  }
  return { malformed, tornTail, hasTailBytes };
}

/**
 * 只读体检一个会话文件：NUL 空洞、不可解析行、可救行、尾行是否完整。
 * `tailFresh` 的新鲜度阈值由调用方通过 `opts.now` / `opts.freshMs` 注入（不读 env）。
 *
 * @param {string} file
 * @param {{maxScanBytes?: number, tailWindowBytes?: number, now?: number, freshMs?: number}} [opts]
 */
export function inspectSessionFile(file, opts = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { missing: true };
  }
  const scanCap = Number.isFinite(opts.maxScanBytes) ? opts.maxScanBytes : 0;
  const scanned = scanCap > 0 ? Math.min(stat.size, scanCap) : stat.size;
  const head = scanned > 0 ? readRange(file, 0, scanned) : Buffer.alloc(0);

  const nulOffsets = [];
  for (let i = head.indexOf(0); i !== -1; i = head.indexOf(0, i + 1)) {
    if (nulOffsets.length < 10) nulOffsets.push(i);
  }

  const tailWindow =
    Number.isFinite(opts.tailWindowBytes) && opts.tailWindowBytes > 0
      ? Math.floor(opts.tailWindowBytes)
      : DEFAULT_TAIL_WINDOW_BYTES;
  const tailStart = Math.max(0, stat.size - tailWindow);
  const tail =
    tailStart === 0 ? head.subarray(Math.max(0, head.length - tailWindow)) : readRange(file, tailStart, stat.size);
  const lastNl = tail.lastIndexOf(10);
  const tailPartial = tail.length > 0 && lastNl !== tail.length - 1;
  const tailBytes = tailPartial ? tail.length - 1 - lastNl : 0;

  // 行级统计（只统计扫描窗口内；窗口末尾的半行由 tailPartial 单独表达，不重复算坏行）
  let lines = 0;
  let badLines = 0;
  let salvageable = 0;
  let nulLines = 0;
  if (head.length) {
    const parts = head.toString("utf8").split("\n");
    const dropLast = tailPartial || scanned < stat.size;
    for (let i = 0; i < parts.length; i += 1) {
      const line = parts[i];
      if (!line) continue;
      if (i === parts.length - 1 && dropLast) break;
      lines += 1;
      if (line.includes("\u0000")) nulLines += 1;
      else {
        try {
          JSON.parse(line);
        } catch {
          badLines += 1;
          if (salvageLine(line)) salvageable += 1;
        }
      }
    }
  }

  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const freshMs = Number.isFinite(opts.freshMs) ? opts.freshMs : 0;
  const tailFresh = tailPartial && freshMs > 0 && now - stat.mtimeMs < freshMs;

  return {
    missing: false,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    scanned,
    truncatedScan: scanned < stat.size,
    lines,
    badLines,
    salvageable,
    nulLines,
    nulOffsets,
    tailPartial,
    tailFresh,
    tailBytes,
    lastWriteMs: now - stat.mtimeMs,
  };
}

/**
 * 只读尾窗文本：返回文件末尾最多 `tailBytes` 字节；`truncatedHead` 表示窗口没从文件头开始；
 * `byteOffset` 是返回文本首字节在文件里的偏移（会跳过 UTF-8 续字节，避免半字符产生替换符）。
 *
 * @param {string} file
 * @param {number} tailBytes
 * @returns {{text: string, truncatedHead: boolean, byteOffset: number}}
 */
export function readTailText(file, tailBytes) {
  const fd = fs.openSync(file, "r");
  try {
    const st = fs.fstatSync(fd);
    const requested = Number.isFinite(Number(tailBytes)) && Number(tailBytes) > 0 ? Math.floor(Number(tailBytes)) : 0;
    const len = Math.min(st.size, requested);
    const windowStart = st.size - len;
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const got = fs.readSync(fd, buf, off, len - off, windowStart + off);
      if (got === 0) break;
      off += got;
    }
    const slice = off === len ? buf : buf.subarray(0, off);
    let skip = 0;
    if (windowStart > 0) {
      while (skip < slice.length && (slice[skip] & 0xc0) === 0x80) skip += 1;
    }
    const text = (skip > 0 ? slice.subarray(skip) : slice).toString("utf8");
    return { text, truncatedHead: st.size > len, byteOffset: windowStart + skip };
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------- 语义层

/**
 * 活跃分支：按 id/parentId 从最后一条带 id 的 entry 回溯到 root；v1 旧格式（无 id）退化为文件线性顺序。
 *
 * @param {any[]} entries
 * @returns {any[]} 从 root 到 leaf 的 entry 列表
 */
export function activeBranchEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const byId = new Map();
  let leaf = null;
  let hasAnyId = false;
  for (const entry of list) {
    // 会话头（type=session）的 id 是 sessionId，不是 entry 树节点，别混进 parentId 回溯。
    if (entry && entry.type !== "session" && typeof entry.id === "string" && entry.id) {
      hasAnyId = true;
      byId.set(entry.id, entry);
      leaf = entry;
    }
  }
  if (!hasAnyId || !leaf) return list.slice();
  const chain = [];
  const seen = new Set();
  let cur = leaf;
  while (cur) {
    if (seen.has(cur.id)) break;
    seen.add(cur.id);
    chain.push(cur);
    if (!cur.parentId) break;
    cur = byId.get(cur.parentId) ?? null;
  }
  chain.reverse();
  return chain;
}

/**
 * 统计一段会话条目（通常是 `activeBranchEntries()` 的结果）的轮次/工具调用规模。
 * 纯只读、不判断政策阈值（最低线/交接线/上限由消费方决定）。
 *
 * 口径：
 *  - userTurns：role=user 的消息条数（含真实输入、恢复首句、注入的用户消息）
 *  - assistantTurns：role=assistant 的消息条数（每一轮 LLM 响应计 1）
 *  - validAssistantTurns：assistantTurns 中 stopReason 不是 error/aborted 的条数
 *  - toolCalls：assistant content 里 type=toolCall（兼容旧名 tool_use）的块数
 *  - totalCalls：assistantTurns + toolCalls
 *  - modelIds：assistant 消息出现过的模型 id 去重列表（按出现顺序）
 *  - lastModel / lastProvider：最后一条 assistant 消息记录的模型/provider（没有则 null）
 *
 * @param {any[]} entries
 * @returns {{userTurns:number, assistantTurns:number, validAssistantTurns:number, toolCalls:number, totalCalls:number, modelIds:string[], lastModel:string|null, lastProvider:string|null}}
 */
export function countSessionTurns(entries) {
  const { nestedToolCalls, allToolCalls, ...turns } = countSessionActivity(entries);
  return turns;
}

/**
 * 在原轮次统计上增加外层工具结果记录的嵌套调用数，以及顶层与嵌套之和。
 * 失败和未完成批次中已记录的调用也计入；不重复计工具自报的 details.calls。
 *
 * @param {any[]} entries
 * @returns {ReturnType<typeof countSessionTurns> & {nestedToolCalls:number, allToolCalls:number}}
 */
export function countSessionActivity(entries) {
  let userTurns = 0;
  let assistantTurns = 0;
  let validAssistantTurns = 0;
  let toolCalls = 0;
  let nestedToolCalls = 0;
  const modelIds = [];
  let lastModel = null;
  let lastProvider = null;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || entry.type !== "message") continue;
    const message = entry.message;
    if (!message || typeof message !== "object") continue;
    const role = message.role;
    if (role === "user") {
      userTurns += 1;
      continue;
    }
    if (role === "toolResult") {
      const calls = message.nestedCalls?.calls;
      if (Array.isArray(calls)) nestedToolCalls += calls.length;
      continue;
    }
    if (role !== "assistant") continue;
    assistantTurns += 1;
    if (message.stopReason !== "error" && message.stopReason !== "aborted") validAssistantTurns += 1;
    const content = Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      if (block && (block.type === "toolCall" || block.type === "tool_use")) toolCalls += 1;
    }
    if (typeof message.model === "string" && message.model) {
      lastModel = message.model;
      if (!modelIds.includes(message.model)) modelIds.push(message.model);
    }
    if (typeof message.provider === "string" && message.provider) lastProvider = message.provider;
  }
  return {
    userTurns,
    assistantTurns,
    validAssistantTurns,
    toolCalls,
    totalCalls: assistantTurns + toolCalls,
    modelIds,
    lastModel,
    lastProvider,
    nestedToolCalls,
    allToolCalls: toolCalls + nestedToolCalls,
  };
}

/**
 * Pi fork 会复制父分支条目，时间仍早于新 session header。按 pi-subagents 的
 * fork 边界排除历史，普通会话不切；缺时间戳时保留，不能把未知当作继承。
 */
export function ownSessionEntries(entries, header) {
  const start = header?.parentSession ? Date.parse(header.timestamp) : NaN;
  if (!Number.isFinite(start)) return entries;
  return entries.filter((entry) => {
    const time = entry?.message?.timestamp;
    return !((Number.isFinite(time) ? time : Date.parse(entry?.timestamp)) < start);
  });
}

/**
 * 分支某点之后最后一个 compaction 的标识（id 或 timestamp），没有返回 null。
 * @param {any[]} branch
 * @param {number} branchIndex
 * @returns {string | null}
 */
export function compactionAfter(branch, branchIndex) {
  let found = null;
  for (let i = branchIndex + 1; i < branch.length; i += 1) {
    const entry = branch[i];
    if (entry?.type === "compaction") found = entry;
  }
  if (!found) return null;
  return found.id ?? found.timestamp ?? null;
}

/**
 * 目标会话末尾是否有「明显不完整」信号（与选中哪条 pick 无关，只看活跃分支/文件尾部）。
 * 返回简单信号名列表；空数组表示尾部看起来正常。
 *
 * @param {any[]} entries
 * @param {any[]} branch
 * @returns {string[]}
 */
export function sessionTailSignals(entries, branch) {
  const signals = [];
  const list = Array.isArray(entries) ? entries : [];
  const idEntries = list.filter(
    (entry) => entry && entry.type !== "session" && typeof entry.id === "string" && entry.id,
  );
  if (idEntries.length > 0 && branch.length > 0) {
    const indexById = new Map();
    idEntries.forEach((entry, index) => indexById.set(entry.id, index));
    const branchIds = new Set(branch.map((entry) => entry.id).filter((id) => typeof id === "string"));
    const offBranch = idEntries.some((entry) => !branchIds.has(entry.id));
    const positions = branch
      .map((entry) => indexById.get(entry.id))
      .filter((index) => typeof index === "number");
    let gap = false;
    for (let i = 1; i < positions.length; i += 1) {
      if (positions[i] !== positions[i - 1] + 1) {
        gap = true;
        break;
      }
    }
    const knownIds = new Set(idEntries.map((entry) => entry.id));
    const headerId = list[0]?.type === "session" && typeof list[0]?.id === "string" ? list[0].id : null;
    if (headerId) knownIds.add(headerId);
    const danglingParent = branch.some(
      (entry) =>
        typeof entry?.parentId === "string" && entry.parentId.length > 0 && !knownIds.has(entry.parentId),
    );
    if (gap || offBranch) signals.push("branchForkOrRollback");
    if (danglingParent) signals.push("branchBroken");
  }

  const tail = branch[branch.length - 1];
  if (tail?.type === "message" && tail.message?.role === "user") signals.push("unfinishedTail");
  let lastAssistantStop = null;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type === "message" && entry.message?.role === "assistant") {
      lastAssistantStop = typeof entry.message.stopReason === "string" ? entry.message.stopReason : null;
      break;
    }
  }
  if (lastAssistantStop && lastAssistantStop !== "stop" && lastAssistantStop !== "length") {
    signals.push(`tailStopReason=${lastAssistantStop}`);
  }
  return signals;
}

function parseSummaryLineInto(state, line, skipUserText) {
  if (!line || !line.startsWith("{")) return;
  let rec;
  try {
    rec = JSON.parse(line);
  } catch {
    return;
  }
  if (rec && typeof rec === "object" && typeof rec.timestamp === "string" && rec.timestamp) {
    state.lastActivity = rec.timestamp;
  }
  if (rec && rec.type === "session") {
    if (rec.cwd !== undefined && rec.cwd !== null) state.cwd = rec.cwd;
    if (rec.id !== undefined && rec.id !== null) state.id = rec.id;
  } else if (rec && rec.type === "message") {
    const msg = rec.message || {};
    state.messages += 1;
    if (msg.role === "user") {
      const txt = textOfContent(msg.content);
      if (txt.trim() && !(skipUserText && skipUserText(txt))) {
        state.lastUser = txt;
        if (!state.firstUser) state.firstUser = txt;
      }
    } else if (msg.role === "assistant") {
      const txt = textOfContent(msg.content);
      if (txt.trim()) state.lastAssistant = txt;
    }
  }
}

/**
 * 只读归约会话摘要（供 `session-index` 这类索引消费方使用）：
 * `{sessionId, cwd, firstUser, lastUser, lastAssistant, lastActivity, messages}`。
 *
 * 大文件（`size > opts.maxBytes`）只读末尾 `opts.tailBytes` 尾窗并丢掉首个不完整行；否则流式逐行读。
 * `<project_instructions>` 等展示/过滤策略由调用方通过 `opts.skipUserText(text)` 注入，本库不硬编码。
 *
 * @param {string} file
 * @param {{maxBytes?: number, tailBytes?: number, skipUserText?: (text: string) => boolean}} [opts]
 */
export async function reduceSessionSummary(file, opts = {}) {
  const state = {
    id: null,
    cwd: null,
    firstUser: null,
    lastUser: null,
    lastAssistant: null,
    lastActivity: null,
    messages: 0,
  };
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : Infinity;
  const tailBytes =
    Number.isFinite(opts.tailBytes) && opts.tailBytes > 0 ? Math.floor(opts.tailBytes) : 256 * 1024;
  const skipUserText = typeof opts.skipUserText === "function" ? opts.skipUserText : null;
  try {
    const size = fs.statSync(file).size;
    if (size > maxBytes) {
      const { text, truncatedHead } = readTailText(file, tailBytes);
      let usable = text;
      if (truncatedHead) {
        const nl = usable.indexOf("\n");
        if (nl < 0) return null;
        usable = usable.slice(nl + 1);
      }
      for (const line of usable.split(/\r?\n/)) parseSummaryLineInto(state, line, skipUserText);
    } else {
      const stream = fs.createReadStream(file, { encoding: "utf8" });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of rl) parseSummaryLineInto(state, line, skipUserText);
      } finally {
        rl.close();
        stream.destroy();
      }
    }
  } catch {
    return null;
  }
  const sessionId = state.id ? String(state.id) : sessionIdFromFile(file);
  return {
    sessionId,
    cwd: state.cwd,
    firstUser: state.firstUser,
    lastUser: state.lastUser,
    lastAssistant: state.lastAssistant,
    lastActivity: state.lastActivity,
    messages: state.messages,
  };
}

// ---------------------------------------------------------------- 布局 / 列举

function isExcludedDirectory(name, excludedNames, excludedPrefixes) {
  if (excludedNames.has(name)) return true;
  return excludedPrefixes.some((prefix) => name.startsWith(prefix));
}

/**
 * 递归列举会话文件（只读，不跟 symlink）。
 * 默认跳过 `subagent-artifacts`（可用 `excludedDirNames` 追加名字、`excludedDirPrefixes` 追加前缀）；
 * `includeGz` 同时收 `.jsonl.gz`；`headerProbe` 只保留前 `headerProbeChars` 字符含
 * `headerMarker`（默认 `"type":"session"`）的文件。
 *
 * @param {string} root
 * @param {{maxDepth?: number, excludedDirNames?: string[], excludedDirPrefixes?: string[], includeGz?: boolean,
 *          headerProbe?: boolean, headerProbeBytes?: number, headerProbeChars?: number, headerMarker?: string}} [opts]
 * @returns {string[]}
 */
export function listSessionFiles(root, opts = {}) {
  const maxDepth = Number.isFinite(opts.maxDepth) ? Math.max(0, Math.floor(opts.maxDepth)) : 5;
  const excludedNames = new Set([
    "subagent-artifacts",
    ...(Array.isArray(opts.excludedDirNames) ? opts.excludedDirNames.map(String) : []),
  ]);
  const excludedPrefixes = Array.isArray(opts.excludedDirPrefixes) ? opts.excludedDirPrefixes.map(String) : [];
  const includeGz = opts.includeGz === true;
  const fileRe = includeGz ? SESSION_FILE_RE : /\.jsonl$/i;
  const files = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth && !isExcludedDirectory(entry.name, excludedNames, excludedPrefixes)) {
          walk(full, depth + 1);
        }
      } else if (entry.isFile() && fileRe.test(entry.name)) {
        files.push(full);
      }
    }
  };
  walk(root, 0);
  if (opts.headerProbe !== true) return files;
  const probeBytes =
    Number.isFinite(opts.headerProbeBytes) && opts.headerProbeBytes > 0 ? Math.floor(opts.headerProbeBytes) : 4096;
  const probeChars =
    Number.isFinite(opts.headerProbeChars) && opts.headerProbeChars > 0 ? Math.floor(opts.headerProbeChars) : 200;
  const marker = typeof opts.headerMarker === "string" ? opts.headerMarker : '"type":"session"';
  return files.filter((file) => {
    try {
      const size = fs.statSync(file).size;
      const head = readRange(file, 0, Math.min(probeBytes, size));
      return head.toString("utf8").slice(0, probeChars).includes(marker);
    } catch {
      return false;
    }
  });
}

/**
 * 文件名 → sessionId：去掉 `.gz` / `.jsonl` 后取最后一个 `_` 之后的部分（没有 `_` 用整个 stem）。
 * @param {string} file
 * @returns {string}
 */
export function sessionIdFromFile(file) {
  const base = path.basename(String(file)).replace(/\.gz$/i, "").replace(/\.jsonl$/i, "");
  const idx = base.lastIndexOf("_");
  return idx >= 0 ? base.slice(idx + 1) : base;
}

/**
 * cwd → 会话 bucket 目录名（`--<trimmed path with /,\\: replaced by ->--`）。
 * @param {string} cwd
 * @returns {string}
 */
export function sessionBucketName(cwd) {
  const raw = String(cwd ?? "");
  const trimmed = raw.replace(/^[/\\]+|[/\\]+$/g, "");
  const slugged = trimmed.replace(/[/\\:]/g, "-");
  return `--${slugged}--`;
}

/**
 * `<agentDir>/sessions` 根（env 解析由调用方完成并传入 agentDir）。
 * @param {string} agentDir
 * @returns {string}
 */
export function sessionsRoot(agentDir) {
  return path.join(String(agentDir ?? ""), "sessions");
}
