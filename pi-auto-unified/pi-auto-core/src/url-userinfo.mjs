/** Offsets into the original text. Never decode the whole document (in particular,
 * an escaped slash in a password isn't the start of a path). A scheme may only
 * start at the beginning of a run, not at every suffix of a long identifier. */
const mask = "[REDACTED:URL_USERINFO]";
const boundary = /[\s"`<>|{}，。；、！？“”‘’（）【】]/;
const punctuation = /[.,;:!?]/;
const opener = /[a-z][a-z\d+.-]*(?::|%3a)(?:\\*\/|%2f){2}/i;
const startsWithScheme = new RegExp(`^${opener.source}`, "i");

function* ranges(text) {
  // Skip a numeric/list prefix even when the next text block starts without
  // whitespace. The lookbehind prevents retries on every suffix of a non-URL.
  const scheme = new RegExp(`(?<![a-z\\d+.-])[\\d+.-]*(${opener.source})`, "gi");
  const adjacent = new RegExp(opener.source, "iy");
  for (let match; (match = scheme.exec(text));) {
    let i = scheme.lastIndex;
    const start = i - match[1].length;
    const encoded = /%2f/i.test(match[1]);
    let colon = false, found = false;
    // Only the authority can supply the two separators. Permit malformed
    // userinfo (including apostrophes, multiple colons and empty fields).
    for (; i < text.length; i++) {
      const ch = text[i];
      if (boundary.test(ch) || /[/?#\\]/.test(ch)) break;
      // A quoted list can put an address right after an ordinary port. A
      // single apostrophe followed by a comma is legal *inside* userinfo.
      if (ch === "'" && /^(?:[,;]'|[\])])/.test(text.slice(i + 1, i + 3))) break;
      const octet = ch === "%" ? text.slice(i + 1, i + 3).toLowerCase() : "";
      if (encoded && /^(2f|3f|23)$/.test(octet)) break;
      if (ch === ":" || octet === "3a") colon = true;
      if (colon && (ch === "@" || octet === "40")) {
        i += ch === "@" ? 1 : 3;
        found = true;
        break;
      }
    }
    if (!found) continue;

    // Consume host, path, query and fragment. Keep syntax outside the link,
    // including an unmatched closing bracket, but not IPv6's own brackets.
    let square = 0, round = 0;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (boundary.test(ch) || (ch === "'" && !/\w/.test(text[i + 1] ?? ""))) break;
      if (ch === "\\" && text[i + 1] !== "/" && text[i + 1] !== "\\") break;
      if (ch === "[") square++;
      if (ch === "(") round++;
      if (ch === "]" && --square < 0) break;
      if (ch === ")" && --round < 0) break;
      if (ch === "," || ch === ";") {
        adjacent.lastIndex = i + 1;
        if (adjacent.test(text)) break;
      }
    }
    scheme.lastIndex = i;
    while (punctuation.test(text[i - 1])) i--;
    yield [start, i];
  }
}

/** Scan a run of adjacent text blocks as one string, then split replacements
 * back over the original blocks. A spanning match belongs to its first block. */
export function maskUserinfo(parts, counts) {
  const text = parts.join("");
  if (!text.includes("@") && !text.includes("%40")) return parts;
  const matches = ranges(text);
  let hit = matches.next().value;
  if (!hit) return parts;
  let offset = 0;
  return parts.map(part => {
    const end = offset + part.length;
    let cursor = offset, out = "";
    while (hit && hit[0] < end) {
      const [start, stop] = hit;
      if (start >= offset) {
        counts.urlUserinfo++;
        out += text.slice(cursor, start) + mask;
      }
      cursor = stop;
      if (stop > end) break;
      hit = matches.next().value;
    }
    offset = end;
    return out + text.slice(cursor, end);
  });
}

/** Join only adjacent text, not fields or messages. A fresh scheme after a
 * complete opener starts a new link even when blocks have no whitespace. */
export function maskTextBlocks(items, counts) {
  const parts = new Map();
  for (let i = 0; i < items.length;) {
    const start = i;
    let opened = false;
    while (i < items.length && items[i]?.type === "text" && typeof items[i].text === "string") {
      const text = items[i].text;
      if (opened && startsWithScheme.test(text)) break;
      opened ||= /(?::|%3a)(?:\\*\/|%2f){2}/i.test(text);
      i++;
    }
    if (start === i) { i++; continue; }
    if (i === start + 1) continue;
    const texts = items.slice(start, i).map(item => item.text);
    maskUserinfo(texts, counts).forEach((text, j) => parts.set(String(start + j), text));
  }
  return parts;
}
