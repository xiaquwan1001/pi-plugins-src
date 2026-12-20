#!/usr/bin/env python3
"""build.py — 由 registry.tsv 生成统一入口的机器产物。

产物（全部只读 registry.tsv + 会话库，不碰任何项目文件）：
  README.md      总表（按 group 分组）+ 使用说明 + 会话入口
  sessions.md    每个项目的相关开发会话（从会话 jsonl 里数真实提及）
  会话归属      相关会话实体搬进 --home-xuqianhui-pi-plugins--/，原 slug 目录留软链

用法：
  ./build.py            # 生成/更新（--write 的别名）
  ./build.py --write
  ./build.py --check    # 只比对，有漂移退出码 1（给门禁用）
  ./build.py --sessions-only
"""
from __future__ import annotations

import csv
import gzip
import json
import os
import re
import subprocess
import time
import sys
from collections import defaultdict

HOME = os.path.expanduser("~")
ROOT = os.path.dirname(os.path.abspath(__file__))
REGISTRY = os.path.join(ROOT, "registry.tsv")
README = os.path.join(ROOT, "README.md")
SESSIONS = os.path.join(ROOT, "sessions.md")
LINKS = os.path.join(ROOT, "links")
AGENT_DIR = os.environ.get("PI_AGENT_DIR") or os.path.join(HOME, ".pi/agent")
SESSION_ROOTS = [os.path.join(AGENT_DIR, "sessions")]
GROUPS = ["自研插件", "上游分支", "本机扩展", "补丁集", "配套工具"]
ORIGIN_GROUPS = ["原创", "fork", "附属", "仅参考", "未标注"]
# 目录里不登记在册的结构件/生成器（白名单，不报）：它们不是包，进 README 只会盖住真正想抓的东西。
# 2026-12-09 第 7 轮审计 A4-F15：旧判据是「顶层出现未登记条名就报」，于是 package.json / node_modules /
# scripts / bin …… 全被列成「未登记在册」，一条「新包忘了登记」埋在 17 行噪声里。现在只对**像包的目录**报警
# （含 package.json 的 npm 包，或含 extensions/ 的 pi 扩展），其余结构件白名单跳过。
UNREGISTERED_WHITELIST = {
    "package.json", "package-lock.json", "node_modules", "scripts", ".github", "bin", ".pi",
    "archive", "tsconfig.json", "build.py", "registry.tsv", "sessions.md", "README.md",
    ".gitignore", ".git", "links",
}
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
            name, group, path, legacy, repo, install, status, summary = [c.strip() for c in cols[:8]]
            origin = cols[8].strip() if len(cols) > 8 else "未标注"
            rows.append(
                dict(name=name, group=group, path=path, legacy=legacy, repo=repo,
                     install=install, status=status, summary=summary, origin=origin,
                     abspath=os.path.expanduser(path))
            )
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
# 只用来**筛会话文件**（本机 SSOT 生成物），不写进任何文档正文；想让生成物指到别处就设这个环境变量。
LEGACY_HOMES = [h for h in (os.environ.get("PI_LEGACY_HOMES") or "/home/xuqianhui1001").split(":") if h]
# 文档文案里列旧家目录用（带尾斜杠，与路径前缀同形）。
LEGACY_HOME_LABEL = "、".join(f"`{h.rstrip('/')}/`" for h in LEGACY_HOMES)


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


# ---------------------------------------------------------------- readme
# 裸私活项目名（不是 `PI_HUB_*` 环境变量/契约变量）：公开文档里一律叫「the hub project」。
# 与 scripts/private-patterns.mjs 的 generalize 表同口径（那边管快照通用化，这里管生成物）。
PRIVATE_PROJECT_NAMES = [
    (re.compile(r"\bpi-hub\b(?![_\w.-])"), "the hub project"),
]


def neutralize(text):
    for pat, to in PRIVATE_PROJECT_NAMES:
        text = pat.sub(to, text)
    return text


def md_cell(s):
    return neutralize(s.replace("|", "／"))


def origin_key(s):
    """'附属（依赖 pi-subagents）' -> '附属'"""
    return re.split(r"[（(]", s or "未标注", maxsplit=1)[0].strip() or "未标注"


def origin_note(s):
    m = re.search(r"[（(](.+)[）)]\s*$", s or "")
    return m.group(1).strip() if m else ""


def looks_like_package(name):
    """包的两条入口形态：有 package.json（npm 包）或有 extensions/（pi 扩展目录）。"""
    path = os.path.join(ROOT, name)
    if not os.path.isdir(path):
        return False
    return os.path.exists(os.path.join(path, "package.json")) or os.path.isdir(os.path.join(path, "extensions"))


def unregistered_entries(rows):
    claimed = {os.path.basename(os.path.expanduser(r["path"])) for r in rows}
    return [n for n in sorted(os.listdir(ROOT))
            if n not in claimed and n not in UNREGISTERED_WHITELIST
            and not n.startswith(".") and looks_like_package(n)]


def render_load_order():
    """现读 settings.json / extensions / local-packages，不写死（写死会跟着退役漂移）。"""
    L = ["## 加载顺序（谁在真正生效，refresh 时现读）", ""]
    pkgs = []
    try:
        with open(os.path.join(AGENT_DIR, "settings.json"), encoding="utf-8") as f:
            pkgs = list(json.load(f).get("packages") or [])
    except (OSError, ValueError):
        L.append("1. `~/.pi/agent/settings.json`：读不到")
        pkgs = None
    if pkgs is not None:
        L.append("1. `settings.json` 的 `packages`（%d）：%s" % (
            len(pkgs), "、".join(f"`{p}`" for p in pkgs) or "（空）"))
    ext_dir = os.path.join(AGENT_DIR, "extensions")
    try:
        exts = sorted(os.listdir(ext_dir))
    except OSError:
        exts = []
    linked, plain = [], []
    for e in exts:
        p = os.path.join(ext_dir, e)
        if os.path.islink(p):
            linked.append(f"`{e}` -> `{os.path.realpath(p).replace(HOME, '~')}`")
        else:
            plain.append(e)
    L.append("2. `~/.pi/agent/extensions/` 自动加载（%d）：%s" % (
        len(exts), "、".join(linked) or "（无软链）"))
    if plain:
        L.append("   目录内的非软链件（本地件/补丁/备份，不来自本仓）：" + "、".join(f"`{p}`" for p in plain))
    lp_dir = os.path.join(AGENT_DIR, "local-packages")
    lp_exists = os.path.isdir(lp_dir)
    try:
        lps = sorted(os.listdir(lp_dir))
    except OSError:
        lps = []
    if lps:
        L.append("3. `~/.pi/agent/local-packages/`：" + "、".join(
            f"`{n}` -> `{os.path.realpath(os.path.join(lp_dir, n)).replace(HOME, '~')}`"
            + ("（失效软链）" if not os.path.exists(os.path.join(lp_dir, n)) else "") for n in lps))
    elif lp_exists:
        L.append("3. `~/.pi/agent/local-packages/`：空")
    else:
        # 目录不存在 ≠ 空：写成「空」会让文档里出现一条本机解析不到的路径（docs-health root-readme 报 WARN）
        L.append("3. `~/.pi/agent/local-packages/`：（目录不存在；只有 pi install 装本地包时才创建）")
    L.append("4. 不在这三处的（`pi-archimedes` 分支）只做源码维护，运行时装的是 npm 版或打过补丁的 dist")
    return L


def build_readme(rows):
    L = []
    L.append("# 本机 pi 插件 / 扩展 统一入口")
    L.append("")
    L.append("> 本机生成物（由 `build.py` 按 `registry.tsv` + 会话库拼出）——改内容请改 registry，别改本文件；"
             "公开面由 `scripts/export-public-snapshot.sh` 重新生成（它不沿用本文件）。")
    L.append("")
    L.append("自己和深度改过的 [pi](https://pi.dev) 插件/扩展的**唯一物理位置**就在这里；"
             "老路径（`~/pi-*`、`~/.pi/agent/extensions/*`、`~/.pi/boot-agents`）全部保留为软链，"
             "所以记忆/技能/AGENTS.md/systemd 里的旧引用照旧能用。")
    L.append("")
    L.append("```bash")
    L.append("pi-plugins            # 总表（含安装方式 / 版本 / 相关会话数）")
    L.append("pi-plugins path loop  # 模糊匹配名字 -> 打印绝对路径（cd 过去）")
    L.append("pi-plugins sessions   # 每个项目哪些会话做过它")
    L.append("pi-plugins doctor     # 路径 / git 状态 / settings.json 接线体检")
    L.append("pi-plugins refresh    # 改完 registry.tsv 重建本文件 + sessions.md，并把新会话实体搬进来")
    L.append("pi-plugins resume     # 在入口目录里 pi --resume（下面这些会话已在列表里）")
    L.append("")
    L.append("```bash")
    L.append("bash tools/verify.sh                         # 仓根单入口：契约 + 发布面 + 发布扫描 + typecheck（--tests 再加逐包用例数对账）")
    L.append("npm install                                  # 一次装全部 workspace（含 workspace 互相链接）")
    L.append("npm run test -w pi-mailbox                   # 单包验证（-w 用目录名或包名）")
    L.append("node tests/contracts/contract-check.mjs       # 跨仓契约 gate（monorepo 里能真跑）")
    L.append("bash archive/plans/monorepo-20261206/release.sh --dry-run   # 发布面自检（真发用 --publish）")
    L.append("```")
    L.append("```")
    L.append("")
    L.append(f"- 注册表 SSOT：`{ROOT}/registry.tsv`（一行一个项目，改这里而不是改本文件）")
    L.append("- 目录即入口：`ls ~/pi-plugins` 就是全部项目（**monorepo**：一个 git 仓 `xiaquwan1001/pi-plugins`，每个子目录仍是独立 npm 包）")
    L.append("- `registry.tsv` 的 `legacy` 列记着原位软链，核对：`pi-plugins legacy`")
    L.append("")
    L.append("## 仓库文档")
    L.append("")
    L.append("- [`docs/ownership.md`](./docs/ownership.md) — 状态根/注册面/能力 owner 与边界不变量")
    L.append("- [`docs/capabilities.md`](./docs/capabilities.md) — 能力单一实现清单与 G5 棘轮口径")
    L.append("- [`docs/night-ops.md`](./docs/night-ops.md) — 夜间工作服务运维盘点口径")
    L.append("- [`docs/contract-mailbox.md`](./docs/contract-mailbox.md) — mailbox 跨仓契约")
    L.append("")
    # 来源分类（与 group 正交：group 说装在哪，origin 说东西是谁的/依不依赖别人）
    L.append("## 按来源分类（原创 / fork / 附属 / 仅参考）")
    L.append("")
    L.append("| 来源 | 项目 | 说明 |")
    L.append("|---|---|---|")
    # 已退役的条目只在下面「已退役」段出现，不再计入来源分类与 group 表（否则会被当成活跃项目读）
    retired = [r for r in rows if r["status"].startswith("退役")]
    active = [r for r in rows if not r["status"].startswith("退役")]
    for og in ORIGIN_GROUPS:
        grp = [r for r in active if origin_key(r["origin"]) == og]
        if not grp:
            continue
        for r in grp:
            L.append("| {og} | **{n}** | {nt} |".format(
                og=og, n=r["name"], nt=md_cell(origin_note(r["origin"])) or "—"))
    L.append("")
    L.append("计数：" + "、".join(
        f"{og} {len([r for r in active if origin_key(r['origin']) == og])}" for og in ORIGIN_GROUPS if og != "未标注" or any(
            origin_key(r["origin"]) == "未标注" for r in active)) +
        (f"；已退役 {len(retired)}（见下节，不加载）" if retired else "") + "。")
    L.append("口径：**原创** = 自己写的独立实现；**fork** = 已有上游仓的分支；"
             "**附属** = 缺父插件就没意义；**仅参考** = 留档/已被别处取代，不再单独生效。")
    L.append("")
    if retired:
        L.append("## 已退役（不再加载，仅留档）")
        L.append("")
        L.append("| 项目 | 退役版本与替代 | 物理路径 / 仓库 |")
        L.append("|---|---|---|")
        for r in retired:
            path = f"`{r['path']}`"
            if r["repo"] and r["repo"] != "无":
                path += f"<br>{r['repo']}"
            L.append("| **{n}** | {st} | {pa} |".format(
                n=r["name"], st=md_cell(r["status"]), pa=md_cell(path)))
        L.append("")
    unreg = unregistered_entries(rows)
    if unreg:
        L.append("## 目录里未登记在册的条目")
        L.append("")
        for name in unreg:
            L.append(f"- `{name}` — 像包的目录但没登记：要么加进 registry.tsv，要么在 UNREGISTERED_WHITELIST 说明它是结构件")
        L.append("")
    for g in GROUPS:
        grp = [r for r in active if r["group"] == g]
        if not grp:
            continue
        L.append(f"## {g}（{len(grp)}）")
        L.append("")
        L.append("| 项目 | 作用 | 装在哪 | 状态 | 物理路径 / 仓库 | 原位软链 |")
        L.append("|---|---|---|---|---|---|")
        for r in grp:
            path = f"`{r['path']}`"
            if r["repo"] and r["repo"] != "无":
                path += f"<br>{r['repo']}"
            L.append("| **{n}** | {sm} | {ins} | {st} | {pa} | `{lg}` |".format(
                n=r["name"], sm=md_cell(r["summary"]), ins=md_cell(r["install"]),
                st=md_cell(r["status"]), pa=md_cell(path), lg=r["legacy"]))
        L.append("")
    L.extend(render_load_order())
    L.append("")
    L.append("## 在入口目录里看/续这些会话")
    L.append("")
    L.append("`cd ~/pi-plugins && pi --resume`（= `pi-plugins resume`）看到的就是这些会话。")
    L.append("相关会话的**实体文件**都在 pi 为这个目录生成的会话库 "
             "`~/.pi/agent/sessions/--home-xuqianhui-pi-plugins--/`（清单：同目录 `.pi-plugins-sessions.json`）。")
    if keep_backlinks():
        L.append("")
        L.append("原 slug 目录里留了同名软链，所以在 `~` 或原项目目录里 `pi --resume` 照样看得见"
                 "（删掉本仓的 `.no-backlinks` 哨兵即恢复此行为）。")
    else:
        L.append("")
        L.append("**原目录不留软链**（本仓有 `.no-backlinks` 哨兵）：这些会话只在本目录的 `pi --resume` 里出现，"
                 "外部同名软链已在 refresh 时清掉，还原清单 `" + LINKS_BACKUP + "`。")
    L.append("")
    L.append("- 注意：会话文件里的 cwd 仍是原目录（多半是 `~`），续跑时工具上下文按原路径走")
    L.append("- 只想看清单不切会话：`pi-plugins sessions <项目> [-p]`")
    L.append("- 搬不动的例外：子代理 run 目录内的 `session.jsonl` 不动（父会话要靠它续跑）")
    L.append("")
    L.append("## 相关会话")
    L.append("")
    L.append(f"- 相关性判定：会话正文里出现该项目的**入口路径**或 registry `legacy` 列的原位路径"
             f"（含 {LEGACY_HOME_LABEL} 旧家目录变体）≥2 次")
    L.append("- 换新机/搬迁前的老会话靠 legacy 路径才认得出来：新增项目时 `legacy` 列旧路径要填准")
    L.append("- 收藏清单与文档对账：`sessions.md` 列出的都是已物理收藏的（含本期没进项目 top-8 的那批）；"
             "末尾带 `⤬未收藏` 的是夜间 runner / 子代理转写件，只列表不搬")
    L.append("- 按项目分组的会话清单：[`sessions.md`](./sessions.md)（自动生成）")
    L.append("- 全库检索：`pi --resume` 的 picker（标题/项目，ctrl+s 排序）、`sess <关键词>`（正文，慢）")
    L.append("")
    return "\n".join(L)


# ---------------------------------------------------------------- main
def write_or_check(path, content, write):
    old = ""
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            old = f.read()
    if old == content:
        return None
    if write:
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)
        return f"wrote {os.path.relpath(path, ROOT)}"
    return f"drift {os.path.relpath(path, ROOT)}"


def main(argv):
    write = "--check" not in argv
    sessions_only = "--sessions-only" in argv
    rows = load_registry()
    out = []
    if write:
        sess_md, _summary, link_targets = build_sessions(rows)
        # sessions.md 是快照：随在跑的会话变化，刷新即写，不参与 --check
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
        if not sessions_only:
            out.append(write_or_check(README, build_readme(rows), write))
    else:
        # --check 只校验「由 registry 决定」的产物，不重扫会话（live 会话必然抖动）
        # 本机外 checkout（CI/别人机器）：README 的接线段是**现读本机 settings.json/extensions** 生成的，
        # 换台机器必然"漂移"——那不是代码漂移。诚实 SKIP（77），别训练人无视红。
        if not os.path.exists(os.path.join(AGENT_DIR, "settings.json")):
            print("SKIP 读不到 ~/.pi/agent/settings.json（本机外 checkout）⇒ README 接线段无从比对")
            return 77
        if not os.path.exists(SESSIONS):
            out.append("drift sessions.md（缺文件，先 refresh）")
        out.append(write_or_check(README, build_readme(rows), write))
    msgs = [m for m in out if m]
    print("\n".join(msgs) if msgs else "无漂移")
    if not write and msgs:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
