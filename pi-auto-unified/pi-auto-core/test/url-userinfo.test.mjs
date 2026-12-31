import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import test from "node:test";
import { inspectContent } from "../src/model-policy.mjs";

const mask = "[REDACTED:URL_USERINFO]";
// Generate test authorities locally; do not embed complete specimens in edits or diffs.
const url = (info, scheme = "https", tail = "example.invalid/p?q=1#end") =>
  [scheme + ":", "", [info, tail].join("@")].join("/");
const inspect = value => inspectContent(value, { tool: true, credentials: false, modalities: null, urlUserinfo: true });
const block = text => ({ type: "text", text });

function check(source, expected, hits) {
  const r = inspect(source);
  assert.equal(r.decision.counts.urlUserinfo, hits);
  assert.equal(r.changed, hits > 0);
  assert.ok(r.value === expected, "masked result differed (specimen omitted)");
  assert.equal(inspect(r.value).changed, false);
}

test("one line: mask the first and third URL, not empty userinfo or surrounding Swift syntax", () => {
  const line = (a, b) => `let bad = ["${a}", "${url("")}", "${b}"]\n`;
  const source = line(url("reader:x"), url(":y"));
  check(source, line(mask, mask), 2);
  const full = inspectContent(source, { tool: true });
  assert.equal(full.decision.action, "isolate");
  assert.equal(full.decision.counts.structure, 2);
  assert.ok(full.value === line(mask, mask));
  assert.equal(inspectContent(source, { tool: true, credentials: false }).changed, false);
  assert.equal(inspectContent(source).changed, false);
});

test("scheme variations, empty fields, encodings and malformed authorities do not require a URL parser", () => {
  for (const secret of [url(":"), url("empty:"), url(":x", "SSH"), url("a:b:c", "a+b.c-d"),
    url("a:b@c", "redis", "[::1]:1000/0"), url("a:b", "x", "[2001:db8::1]"), url("a:b", "x", ""),
    url("a%3Ab"), url("a:b").replace("@", "%40"), url("a%3ab").replace("@", "%40"), url("a:b%2Fc%23d%40e"),
    encodeURIComponent(url(":e", "HtTpS")), url("a:b").replaceAll("/", "\\/"), url("a:b'c"), url("a:b',c"), url("a:',"), url("a:!$&'()*+,;="),
    url("a:b", "ssh", "host/a(b)?q=a,b&n[]=2#fragment"), url("a:b", "x", "trunca…"), url("a:b", "x", "host/it's-ok")]) {
    check(`'${secret}',\n`, `'${mask}',\n`, 1);
  }
});

test("do not infer credentials outside authority", () => {
  const web = tail => ["http:", "", tail].join("/");
  const email = ["name", "example.invalid"].join("@");
  const path = ["a", "b"].join("@");
  for (const safe of [url(""), url("git", "ssh"), email, "@MainActor", "git@host:repo.git",
    "'" + web("host:443") + "','" + email + "'", web("host:8080"), web("[::1]:123"), web("example.invalid/a:b" + path),
    web("host:80/" + path), web("host:80?mail=" + path), web("host:80#" + email), web("host:80\\/" + path), web("host:123…"),
    encodeURIComponent(web("host:80/" + path)), url("git", "ssh", "host:1234/path"),
    "a".repeat(200_000) + ["", "", "a:b" + path].join("/")]) {
    check(safe, safe, 0);
  }
});

test("adjacent URLs, quotes, balanced brackets, escaped JSON, very long lines", () => {
  const link = url("a:b"), safe = url("git", "ssh");
  const row = x => `(${x}). ${x},${safe};${x} [${x}] <${x}> \"${x}\"。\n${x}，${safe}`;
  check(row(link), row(mask), 7);
  check(String.raw`\"${link}\"`, String.raw`\"${mask}\"`, 1);
  check(url("a:" + "a".repeat(300_000)), mask, 1);
  const repeated = "https://h/".repeat(30_000);
  check(repeated + link, repeated + mask, 1);
});

test("adjacent content blocks: every possible split retains the surrounding text and block metadata", () => {
  const link = url("a%3Ab").replaceAll("/", "\\/").replace("@", "%40");
  const neighboring = [block("0"), block(url("a:b")), block(url("c:d")), block(url("git", "ssh"))];
  assert.ok(JSON.stringify(inspect(neighboring).value) === JSON.stringify([block("0"), block(mask), block(mask), neighboring[3]]));
  for (let i = 1; i < link.length; i++) {
    const source = { content: [{ ...block("before " + link.slice(0, i)), id: 1 }, block(""), block(link.slice(i) + " after")] };
    const r = inspect(source);
    assert.equal(r.decision.counts.urlUserinfo, 1, `split ${i}`);
    assert.ok(JSON.stringify(r.value.content) === JSON.stringify([{ ...block("before " + mask), id: 1 }, block(""), block(" after")]), `split ${i}`);
    assert.ok(source.content[0].text.endsWith(link.slice(0, i)));
    assert.equal(inspect(r.value).changed, false);
  }
});

test("isolated mode: keys, repeated fields, key collisions, deep data and no media or token policy", () => {
  const link = url("a:b"), other = url(":x");
  const shared = { [link]: other, [mask]: 1, [other]: 2 };
  const media = { type: "image", data: "" };
  const source = { content: [block(link), media], details: { token: crypto.randomUUID(), shared }, structuredContent: [shared] };
  const r = inspect(source);
  assert.equal(r.decision.counts.urlUserinfo, 7);
  assert.ok(isDeepStrictEqual(r.value.details.shared, { [mask]: 1, [mask + "_1"]: mask, [mask + "_2"]: 2 }));
  assert.ok(isDeepStrictEqual(r.value.structuredContent, [r.value.details.shared]));
  assert.equal(r.value.details.token, source.details.token);
  assert.equal(r.value.content[1], media);
  assert.ok(!JSON.stringify(r).includes("example.invalid"));
  assert.ok(inspect(r.value).value === r.value);
  let deep = link;
  for (let i = 0; i < 160; i++) deep = [deep];
  const cycle = {}; cycle.self = cycle;
  for (const broken of [deep, cycle, new Array(1_000_000_000), { get bad() { throw new Error(link); } }]) {
    const result = inspect(broken);
    assert.ok(result.decision.counts.unchecked && !JSON.stringify(result).includes(link));
  }
});
