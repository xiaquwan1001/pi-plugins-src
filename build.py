#!/usr/bin/env python3
"""build.py — 本机 registry.tsv 的会话快照与会话归属工具（不再生成 README.md）。

公开 README.md 已改为手工维护；本脚本只维护本机产物：
  sessions.md    每个项目的相关开发会话（从会话 jsonl 里数真实提及；实时快照，不入库）
  会话归属      相关会话实体搬进入口目录的会话库，原 slug 目录留软链（可配置）

用法：
  ./build.py            # 刷新 sessions.md + 会话归属
  ./build.py --check    # 校验 registry.tsv 覆盖根 workspaces（不比对 README / 不重扫会话）
  ./build.py --help
"""
from __future__ import annotations

import gzip
import json
import os
import subprocess
import time
import sys
from collections import defaultdict

HOME = os.path.expanduser("~")
ROOT = os.path.dirname(os.path.abspath(__file__))
REGISTRY = os.path.join(ROOT, "registry.tsv")
SESSIONS = os.path.join(ROOT, "sessions.md")
AGENT_DIR = os.environ.get("PI_AGENT_DIR") or os.path.join(HOME, ".pi/agent")
SESSION_ROOTS = [os.path.join(AGENT_DIR, "sessions")]
MIN_MENTIONS = 2          # 会话里提到项目 ≥ 这么多次才算「相关会话」
TOP_PER_PROJECT = 8


# ---------------------------------------------------------------- registry
def load_registry():
    rows = []
    with open(REGISTRY, encoding="utf-8") as f:
        for line in f:
            line = line.rstrip("\n")
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            cols = line.split("\t")
            if len(cols) < 8:
                raise SystemExit(f"registry.tsv 列数不足 8：{line[:60]}")

            name, group, path, legacy, repo, install, lifecycle, summary = [c.strip() for c in cols[:8]]
            origin = cols[8].strip() if len(cols) > 8 else "未标注"
            rows.append(dict(name=name, group=group, path=path, legacy=legacy, repo=repo,
                             install=install, lifecycle=lifecycle, summary=summary, origin=origin,
                             abspath=os.path.expanduser(path)))
    return rows


# ---------------------------------------------------------------- sessions
_META_CACHE = {}


def session_meta(path):
    """(start, title, cwd) —— 从会话文件自带元数据取，不依赖外部索引。

    pi-sessions-index 已于 2026-12-06 退役（原生 picker 已支持 scope=all + 排序），
    这里只读 jsonl/gz 的首行 session 头 + 第一条 user 消息，够生成 sessions.md。
    """
    if path in _META_CACHE:
        return _META_CACHE[path]
    start = title = cwd = ""
    try:
        opener = gzip.open if path.endswith(".gz") else open
        with opener(path, "rt", encoding="utf-8", errors="ignore") as f:
            for _, line in zip(range(400), f):
                line = line.strip()
                if not line:
                    continue
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                if d.get("type") == "session" and not start:
                    start = d.get("timestamp") or ""
                    cwd = d.get("cwd") or ""
                elif d.get("type") == "message" and not title:
                    msg = d.get("message") or {}
                    if msg.get("role") != "user":
                        continue
                    content = msg.get("content") or ""
                    if isinstance(content, str):
                        text = content
                    else:
                        text = " ".join(
                            p.get("text", "") for p in content
                            if isinstance(p, dict) and p.get("type") == "text"
                        )
                    text = " ".join(text.split())
                    if text:
                        title = text
                if start and title:
                    break
    except Exception:
        pass
    _META_CACHE[path] = (start, title, cwd)
    return _META_CACHE[path]


def self_session_files():
    """排除当前正在跑的会话（自己一边写一边扫会导致产物抖动）。"""
    skip = set()
    for var in ("PI_SESSION_FILE", "PI_SESSION_ID"):
        v = os.environ.get(var)
        if v:
            skip.add(os.path.basename(v))
    return skip


# 历史家目录变体：本机账户换过一次家目录（<user> → <user>1001），老会话里的 cwd 仍是旧前缀。
# 只用来**筛会话文件**（本机 SSOT 生成物），不写进任何文档正文。默认空（不假设任何机器路径）；
# 需要匹配旧家目录前缀时用 PI_LEGACY_HOMES 传入（冒号分隔的绝对路径）。
LEGACY_HOMES = [h for h in (os.environ.get("PI_LEGACY_HOMES") or "").split(":") if h]


def legacy_variants(path):
    """把当前家目录下的路径映射成同样多的旧家目录变体（不是家目录下的路径原样返回空）。"""
    out = []
    for old in LEGACY_HOMES:
        # 只换前两段（/home/<user>），保留后面的相对部分
        cur = "/".join(HOME.split("/")[:3])
        if path.startswith(cur + "/"):
            out.append(old.rstrip("/") + path[len(cur):])
    return out


def path_patterns(r):
    """一个项目在会话里可能出现的路径写法：入口实路径 + registry 里登记的原位 legacy 路径，
    每种再补一份旧家目录变体（LEGACY_HOMES，老会话全是那个前缀）。"""
    bases = [r["abspath"]]
    legacy = (r.get("legacy") or "").strip()
    if legacy and legacy not in ("-", "无"):
        bases.append(os.path.expanduser(legacy))
    pats = set()
    for b in bases:
        if not b:
            continue
        pats.add(b)
        pats.update(legacy_variants(b))
    return pats


def candidates(rows):
    """rg 预筛：会话文件里出现过该项目的路径（入口路径 / legacy 路径 / 旧家目录前缀）。"""
    per_project = {}
    roots = SESSION_ROOTS
    for r in rows:
        pats = path_patterns(r)
        args = ["rg", "-l", "-F", "--no-messages", "--no-ignore"]
        for p in pats:
            args += ["-e", p]
        try:
            res = subprocess.run(args + roots, capture_output=True, text=True, timeout=600)
            per_project[r["name"]] = [l for l in res.stdout.splitlines() if l]
        except subprocess.TimeoutExpired:
            per_project[r["name"]] = []
    return per_project


def count_mentions(files, pats, cache):
    """只数 user/assistant 正文里的提及（排除 system 提示里的样板文字）。"""
    scores = defaultdict(int)
    for fp in files:
        if fp not in cache:
            hits = defaultdict(int)
            try:
                with open(fp, encoding="utf-8", errors="ignore") as f:
                    for line in f:
                        if not any(p in line for p in pats):
                            continue
                        try:
                            obj = json.loads(line)
                        except ValueError:
                            continue
                        if not isinstance(obj, dict):
                            # 会话文件里偶有非对象行（裸字符串/数组），跳过而不是让整次 rebuild 崩掉
                            continue
                        if obj.get("role") not in ("user", "assistant", None):
                            continue
                        if obj.get("role") is None and obj.get("type") not in (
                                "message", "user", "assistant"):
                            continue
                        for p in pats:
                            n = line.count(p)
                            if n:
                                hits[p] += n
            except OSError:
                pass
            cache[fp] = hits
        for p, n in cache[fp].items():
            if p in pats:
                scores[fp] += n
    return scores


def build_sessions(rows):
    cand = candidates(rows)
    collected = collected_sessions()
    detail = {}
    link_candidates = set()
    summary = []
    for r in rows:
        pats = path_patterns(r)
        cache = {}
        skip = self_session_files()
        files = [f for f in cand.get(r["name"], []) if not any(s in os.path.basename(f) for s in skip)]
        scores = count_mentions(files, pats, cache)
        items = []
        for fp, n in scores.items():
            if n < MIN_MENTIONS:
                continue
            b = os.path.basename(fp)
            start, title, cwd = session_meta(fp)
            items.append((n, start, title or "(无标题)", b, fp, cwd))
        # 稳定排序：提及次数优先，同次数按时间倒序，再按文件名定序（保证可复现）
        items.sort(key=lambda x: x[3])
        items.sort(key=lambda x: x[1], reverse=True)
        items.sort(key=lambda x: -x[0])
        detail[r["name"]] = items[:TOP_PER_PROJECT]
        for it in items[:TOP_PER_PROJECT]:
            b = os.path.basename(it[4])
            if "_boot-" in b or b.startswith("boot-"):
                continue                            # 夜间 runner 会话不搬
            if "/run-" in it[4] or "subagent-artifacts" in it[4] \
                    or b.endswith("_transcript.jsonl") or b == "session.jsonl":
                continue                            # 子代理 run / 转写件不搬
            link_candidates.add(it[4])
        total = len(scores)
        recent = max((i[1] for i in items), default="")
        summary.append(dict(name=r["name"], total=total, kept=len(items), recent=recent))

    lines = ["# pi 插件项目相关会话", "",
             f"- 快照时间：{time.strftime('%Y-%m-%d %H:%M')}（在跑的会话还在写，数字会变；要看最新就 refresh）",
             f"- 只统计会话正文（排除 system 提示里的样板提及）中真实出现项目路径的次数，阈值 ≥{MIN_MENTIONS}",
             f"- 每个项目最多列 {TOP_PER_PROJECT} 条，按提及次数排序；会话总库用 `pi --resume`（ctrl+p 切 current/all、ctrl+s 切排序）或 `sess`",
             "- 由 `build.py` 生成，勿手改（改 registry.tsv 后跑 `pi-plugins refresh`）", "",
             "| 项目 | 命中会话数 | 最近相关会话 |", "|---|---|---|"]
    for s in summary:
        lines.append(f"| {s['name']} | {s['total']} | {(s['recent'] or '—')[:10]} |")
    lines.append("")
    for r in rows:
        items = detail[r["name"]]
        lines.append(f"## {r['name']} — {r['summary']}")
        lines.append("")
        if not items:
            lines.append(f"（正文里没有 ≥{MIN_MENTIONS} 次提及的会话：多半是在项目目录里直接开工，"
                         f"用 `cd {r['path']} && sessfind --all <关键词>` 查）")
            lines.append("")
            continue
        lines.append("| 时间 | 提及 | 会话标题 | 会话文件 |")
        lines.append("|---|---|---|---|")
        for n, start, title, b, fp, cwd in items:
            t = (start or "")[:16].replace("T", " ")
            title = title.replace("|", "／")[:70]
            mark = "" if b in collected else " ⤬未收藏"
            lines.append(f"| {t} | {n} | {title} | `{b}`{mark} |")
        lines.append("")

    # 已经物理收藏在入口目录、但本期没进任何项目 top-N 的会话：照样列出来，
    # 否则「收藏了什么」和这份文档对不上（轮换是正常的：新会话挤掉老会话的位次）
    listed = {os.path.basename(x[4]) for its in detail.values() for x in its}
    extra = []
    for name, path in sorted(collected.items()):
        if name in listed:
            continue
        start, title, cwd = session_meta(path)
        extra.append(((start or ""), title or "(无标题)", name))
    if extra:
        extra.sort(reverse=True)
        lines.append("## 已收藏、但本期不在任何项目 top-{} 的会话".format(TOP_PER_PROJECT))
        lines.append("")
        lines.append(f"（实体在入口会话库、原 slug 目录留软链；共 {len(extra)} 条，按时间倒序）")
        lines.append("")
        lines.append("| 时间 | 会话标题 | 会话文件 |")
        lines.append("|---|---|---|")
        for start, title, name in extra:
            lines.append(f"| {start[:16].replace('T', ' ')} | {title.replace('|', '／')[:70]} | `{name}` |")
        lines.append("")
    return "\n".join(lines) + "\n", {s["name"]: s for s in summary}, sorted(link_candidates)


def collected_sessions():
    """读收藏清单：basename -> 绝对物理路径（只看还在的）。"""
    mpath = os.path.join(session_dir_for(), SESSIONS_MAP)
    if not os.path.exists(mpath):
        return {}
    try:
        with open(mpath, encoding="utf-8") as f:
            phys = json.load(f).get("physical", {})
    except Exception:
        return {}
    return {n: p for n, p in phys.items() if os.path.exists(p)}


# -------------------------------- 会话：物理在入口目录，原位 slug 目录留软链
ENTRY_CWD = ROOT
SESSIONS_MAP = ".pi-plugins-sessions.json"
NO_BACKLINKS_SENTINEL = os.path.join(ROOT, ".no-backlinks")   # 存在 = 不在原 slug 目录留软链
LINKS_BACKUP = ".pi-plugins-outside-links.json"              # 删软链前的还原清单


def keep_backlinks():
    """原 slug 目录要不要留同名软链（默认留；放一个 .no-backlinks 就改成不留）。"""
    return not os.path.exists(NO_BACKLINKS_SENTINEL)


def prune_backlinks(write=True):
    """把所有指向入口会话库的**外部软链**清掉（先记还原清单），确保物理文件只在入口目录。
    只删软链，永远不碰实体文件。"""
    d = session_dir_for()
    real_d = os.path.realpath(d)
    removed = []
    for dp, dn, fns in os.walk(os.path.dirname(real_d)):
        if os.path.realpath(dp) == real_d:
            continue
        for f in fns:
            p = os.path.join(dp, f)
            if not os.path.islink(p):
                continue
            tgt = os.path.realpath(p)
            if tgt.startswith(real_d + os.sep):
                removed.append({"link": p, "target": tgt})
    if write and removed:
        with open(os.path.join(d, LINKS_BACKUP), "w", encoding="utf-8") as f:
            json.dump({"generated": time.strftime("%Y-%m-%d %H:%M"),
                       "note": "删掉的外部软链（还原：ln -s <target> <link>）",
                       "links": removed}, f, ensure_ascii=False, indent=1)
        for r in removed:
            if os.path.islink(r["link"]):
                os.unlink(r["link"])
    return removed


def session_dir_for(cwd=ENTRY_CWD, agent_dir=None):
    """复制 pi 的 getDefaultSessionDir 编码：--home-xuqianhui-pi-plugins--"""
    agent_dir = agent_dir or AGENT_DIR
    safe = "--" + cwd.lstrip("/").replace("/", "-").replace(":", "-") + "--"
    return os.path.join(agent_dir, "sessions", safe)


def adopt_sessions(targets, write=True):
    """让入口目录里每个相关会话都是**实体文件**，原来的 slug 目录留软链
    （老的 `pi --resume` 列表照旧看得见，兼容过渡）。只动清单登记过的文件。"""
    d = session_dir_for()
    mpath = os.path.join(d, SESSIONS_MAP)
    have = {}
    if os.path.exists(mpath):
        try:
            with open(mpath, encoding="utf-8") as f:
                have = json.load(f).get("physical", {})
        except Exception:
            have = {}
    changes = []
    missing = []
    if write:
        os.makedirs(d, exist_ok=True)
    # 先认领：清单里记的 origin 若还是实体，说明还没搬
    for name, origin in list(have.items()):
        if name == "session.jsonl":                 # 子代理 run 内会话不归入口管
            have.pop(name, None)
            continue
        phys = os.path.join(d, name)
        if os.path.exists(phys) and not os.path.islink(phys):
            have[name] = phys                      # 已搬：origin 字段改记实体路径
            continue
        if os.path.exists(origin) and not os.path.islink(origin):
            changes.append(f"搬入 {name}")
            if write:
                os.rename(origin, phys)
                if keep_backlinks():
                    os.symlink(phys, origin)
                have[name] = phys
        else:
            missing.append(name)
    keep = {n: os.path.join(d, n) for n in sorted(have) if os.path.exists(os.path.join(d, n))}
    # 新出现的目标会话：从别处找到实体后搬进来
    for t in targets:
        name = os.path.basename(t)
        phys = os.path.join(d, name)
        if os.path.exists(phys) and not os.path.islink(phys):
            keep[name] = phys
            continue
        if os.path.islink(t) or not os.path.exists(t):
            continue
        if os.path.basename(os.path.dirname(t)) not in ("",) and name == "session.jsonl":
            continue                               # 子代理 run 内会话不动（父会话要续）
        changes.append(f"搬入 {name}")
        if write:
            os.rename(t, phys)
            if keep_backlinks():
                os.symlink(phys, t)
            keep[name] = phys
    if write:
        with open(mpath, "w", encoding="utf-8") as f:
            json.dump({"generated": time.strftime("%Y-%m-%d %H:%M"),
                       "note": ("会话实体在 .pi/agent/sessions/--home-xuqianhui-pi-plugins--/，原 slug 目录留软链"
                                if keep_backlinks() else
                                "会话实体只在 .pi/agent/sessions/--home-xuqianhui-pi-plugins--/，原 slug 目录不留软链"),
                       "physical": keep}, f, ensure_ascii=False, indent=1)
    return changes, len(keep), missing


# ---------------------------------------------------------------- main
def check_registry_coverage(rows):
    """--check：registry.tsv 覆盖根 workspaces 与必需字段（不比对 README / 不重扫会话）。"""
    problems = []
    reg_paths = {os.path.realpath(r["abspath"]) for r in rows if os.path.isdir(r["abspath"])}
    pkg = os.path.join(ROOT, "package.json")
    if os.path.exists(pkg):
        with open(pkg, encoding="utf-8") as f:
            ws = json.load(f).get("workspaces") or []
        for w in ws:
            ap = os.path.realpath(os.path.join(ROOT, w))
            if ap not in reg_paths:
                problems.append(f"workspace 未登记 registry.tsv：{w}")
    for r in rows:
        if not r["path"] or not r["name"] or not r["summary"]:
            problems.append(f"registry 行字段缺失：{r['name'] or '?'}")
    return problems


def main(argv):
    if "-h" in argv or "--help" in argv:
        print(__doc__)
        return 0
    check = "--check" in argv
    rows = load_registry()
    if check:
        problems = check_registry_coverage(rows)
        if problems:
            print("\n".join(problems))
            return 1
        print(f"无漂移（registry.tsv 覆盖 {len(rows)} 行 / 根 workspaces；sessions.md 为实时快照，不参与 --check）")
        return 0
    sess_md, _summary, link_targets = build_sessions(rows)
    out = []
    with open(SESSIONS, "w", encoding="utf-8") as f:
        f.write(sess_md)
    out.append("wrote sessions.md（快照）")
    sess_changes, n_sess, missing = adopt_sessions(link_targets)
    out.extend(sess_changes)
    out.append(f"会话实体 {n_sess} 条 -> {session_dir_for()}"
               + (f"（{len(missing)} 条源已失效）" if missing else ""))
    if not keep_backlinks():
        gone = prune_backlinks(write=True)
        out.append(f"清理外部软链 {len(gone)} 条（还原清单 {LINKS_BACKUP}）" if gone
                   else "外部没有指向入口库的软链")
    print("\n".join(m for m in out if m))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
