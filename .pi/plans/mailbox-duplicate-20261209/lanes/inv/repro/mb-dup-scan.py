import json, os, sys, time, datetime, collections, re

root = os.path.expanduser("~/.pi/agent/sessions")
cut = time.time() - 7 * 86400
files = []
for dirpath, dirnames, filenames in os.walk(root):
    for fn in filenames:
        if not fn.endswith(".jsonl"):
            continue
        p = os.path.join(dirpath, fn)
        try:
            if os.path.getmtime(p) < cut:
                continue
        except OSError:
            continue
        files.append(p)
print("session files (mtime<7d):", len(files))

def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for c in content:
            if isinstance(c, dict) and c.get("type") == "text":
                parts.append(c.get("text") or "")
        return "\n".join(parts)
    return ""

hits = []
scanned = 0
for p in files:
    try:
        fh = open(p, encoding="utf-8", errors="replace")
    except OSError:
        continue
    msgs = []
    for line in fh:
        line = line.strip()
        if not line or '"message"' not in line:
            continue
        try:
            r = json.loads(line)
        except Exception:
            continue
        if r.get("type") != "message":
            continue
        m = r.get("message") or {}
        if m.get("role") != "user":
            continue
        t = text_of(m.get("content")).strip()
        if not t:
            continue
        msgs.append((r.get("timestamp"), t))
    fh.close()
    scanned += 1
    # identical text within 180s anywhere in the file
    by = collections.defaultdict(list)
    for ts, t in msgs:
        by[t].append(ts)
    for t, tss in by.items():
        if len(tss) < 2 or len(t) < 40:
            continue
        tss = sorted(tss)
        for a, b in zip(tss, tss[1:]):
            try:
                da = datetime.datetime.fromisoformat(a.replace("Z", "+00:00"))
                db = datetime.datetime.fromisoformat(b.replace("Z", "+00:00"))
            except Exception:
                continue
            gap = (db - da).total_seconds()
            if gap <= 180:
                hits.append((p, a, b, gap, len(t), t[:120]))
print("files scanned:", scanned)
print("dup user-message pairs (identical text, gap<=180s):", len(hits))
for h in sorted(hits, key=lambda x: x[1])[-40:]:
    print(f"  {os.path.basename(h[0])} {h[1]} -> {h[2]} gap={h[3]:.0f}s len={h[4]}\n      {h[5]!r}")
