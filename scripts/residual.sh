#!/usr/bin/env bash
# residual.sh —— 找出「昨晚被打断、没来得及收尾」的 pi 会话（home 级 + 项目级）。
#
# 为什么需要它：仓库里的 `.pi/memory|plans` 只记「已想清楚要做什么」的待办，
# 而真正被断电/网关断流掐断的活通常**什么都没写**——它们只存在于会话 jsonl 的最后几轮里。
# 明早的总管 agent 必须先看这个清单，否则会漏掉「卡在未收尾阶段、连待办都没写」的任务。
#
# 用法：
#   residual.sh                 # 最近 36 小时内修改过的会话，标出疑似未收尾
#   residual.sh --hours 60      # 放宽窗口
#   residual.sh --all           # 不筛「未收尾」，全列（调试用）
#   residual.sh --brief         # 只列未收尾的，每条一行（给 prompt 里省 token）
set -uo pipefail

HOURS="${HOURS:-36}"
SHOW_ALL=0
BRIEF=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --hours) HOURS="${2:?}"; shift 2 ;;
    --all) SHOW_ALL=1; shift ;;
    --brief) BRIEF=1; shift ;;
    -h|--help) sed -n '2,/^set -/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

python3 - "$HOURS" "$SHOW_ALL" "$BRIEF" <<'PY'
import glob, json, os, sys, time, re

hours = float(sys.argv[1]); show_all = sys.argv[2] == "1"; brief = sys.argv[3] == "1"
now = time.time()
cutoff = now - hours * 3600
HOME = os.path.expanduser("~")

# 会话目录：$HOME 级 + 各项目的 .pi/sessions
dirs = [os.path.join(HOME, ".pi/agent/sessions")]
dirs += glob.glob(os.path.join(HOME, "*/.pi/sessions"))
dirs += glob.glob(os.path.join(HOME, "*/*/.pi/sessions"))

def cwd_of(path):
    # --home-xuqianhui-y700-elden-- => /home/xuqianhui/y700-elden
    d = os.path.basename(os.path.dirname(path))
    m = re.fullmatch(r"--(.*)--", d)
    if m:
        return "/" + m.group(1).replace("-", "/")
    # 项目内 .pi/sessions => 仓库根
    return os.path.dirname(os.path.dirname(os.path.dirname(path)))

def text_of(content):
    if isinstance(content, str):
        return content
    out = []
    for b in content or []:
        if isinstance(b, dict) and b.get("type") == "text":
            out.append(b.get("text") or "")
    return "\n".join(out)

def scan(path):
    last_user = ""
    last_asst = ""
    last_stop = ""
    last_err = ""
    last_ts = 0.0
    truncated = False
    n_bad = 0
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                s = line.strip()
                if not s:
                    continue
                if "\x00" in s:
                    truncated = True
                try:
                    d = json.loads(s)
                except Exception:
                    n_bad += 1
                    truncated = truncated or (len(s) > 40 and not s.startswith("{"))
                    continue
                if d.get("type") != "message":
                    continue
                m = d.get("message") or {}
                role = m.get("role")
                ts = d.get("timestamp") or ""
                if role == "user":
                    t = text_of(m.get("content"))
                    if t.strip():
                        last_user = t.strip().splitlines()[0][:180]
                        last_ts = 0.0
                elif role == "assistant":
                    t = text_of(m.get("content")).strip()
                    last_stop = m.get("stopReason") or ""
                    if t:
                        last_asst = t.splitlines()[-1][:180] if len(t) < 400 else t[-180:]
                    if m.get("errorMessage"):
                        last_err = str(m["errorMessage"])[:120]
    except Exception as e:
        return None
    # 收尾 = 最后一条 assistant 是正常结束(stop/endTurn/length) **且** 有文字；
    # 其余（toolUse=工具还没回、error=断流、aborted、无文字）都算未收尾。
    finished = last_stop in ("stop", "endTurn", "length") and bool(last_asst)
    unfinished = not finished
    return dict(path=path, cwd=cwd_of(path), mtime=os.path.getmtime(path),
                user=last_user, asst=last_asst, stop=last_stop, err=last_err,
                truncated=truncated, bad=n_bad, unfinished=unfinished)

rows = []
for d in dirs:
    for p in glob.glob(os.path.join(d, "*.jsonl")):
        st = os.stat(p).st_mtime
        if st < cutoff:
            continue
        r = scan(p)
        if r:
            r["mtime"] = st
            rows.append(r)

rows.sort(key=lambda r: -r["mtime"])
sel = [r for r in rows if show_all or r["unfinished"]]

if brief:
    for r in sel:
        flag = "中断" if r["truncated"] else (r["stop"] or "?")
        print(f"[{flag}] {time.strftime('%m-%d %H:%M', time.localtime(r['mtime']))} {r['cwd']}")
        print(f"    最后请求：{r['user'] or '（无）'}")
        if r["err"]:
            print(f"    最后错误：{r['err']}")
    if not sel:
        print("（无未收尾会话）")
    sys.exit(0)

print(f"窗口：最近 {hours:g} 小时；会话 {len(rows)} 个，其中疑似未收尾 {sum(r['unfinished'] for r in rows)} 个\n")
for r in sel:
    tag = []
    if r["truncated"]:
        tag.append("文件尾部截断/含 NUL（多为断电），但已写收尾文字" if r["asst"] else "文件尾部截断/含 NUL（多为断电）")
    if r["stop"] == "error":
        tag.append("最后一步是 error")
    if r["stop"] == "toolUse":
        tag.append("最后一步是工具调用、没有收尾文字")
    if r["stop"] == "aborted":
        tag.append("被 abort")
    if not tag and r["unfinished"]:
        tag.append("没有收尾汇报")
    if r["unfinished"] and r["asst"]:
        tag.append("已有部分文字，但最后一步不是正常结束")
    print(f"■ {time.strftime('%m-%d %H:%M', time.localtime(r['mtime']))}  {r['cwd']}")
    print(f"  会话：{os.path.relpath(r['path'], HOME)}")
    print(f"  判据：{'；'.join(tag) if tag else '已收尾（' + (r['stop'] or '无 stopReason') + '）'}")
    print(f"  最后请求：{r['user'] or '（无）'}")
    if r["asst"]:
        print(f"  最后输出：{r['asst']}")
    if r["err"]:
        print(f"  最后错误：{r['err']}")
    print()
PY
