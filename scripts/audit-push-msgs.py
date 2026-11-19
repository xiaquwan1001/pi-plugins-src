#!/usr/bin/env python3
# audit-push-msgs.py —— 审计各项目会话里「无内容纯推动」的用户发言（“继续/可以/按推荐做…”）。
#
# 这些消息 = 自动化的接入口：内容为零、只表达「授权/推进」，最适合由定时器或 pi-run 代发。
#
# 用法：
#   audit-push-msgs.py                 # 全部会话，按项目汇总
#   audit-push-msgs.py --days 14      # 只统计最近 N 天（默认不限）
#   audit-push-msgs.py --list         # 逐条列出（带会话文件与时间）
#   audit-push-msgs.py --project y700-elden
#
# 判据（宁滥勿缺，最后人工过一眼 --list）：
#   用户消息 ≤ 30 字、不含代码/路径/问号，且命中推进词表（继续|可以|嗯|好|行|同意|批准|按…做|做吧|…），
#   并排除 boot 链路注入的【今日必做】/【运行模式】/【本次请求】/【看门狗】/你是总管 等机器消息。
import glob, json, os, sys, time, argparse, re
from collections import Counter, defaultdict

HOME = os.path.expanduser("~")
PUSH = re.compile(
    r"^(好的?|嗯+|哦|行[吧的]?|可以[的呀哈]?|同意|批准|没问题|ok|okay|yes|go[oa]?d?|continue|"
    r"继续(吧|做|执行|推进|干)?|接着(做|来|干)|照(你|此|推荐|建议|计划|待办)做?|按(你|此|推荐|建议|计划|待办|上面)(说|做|办|来)(的)?|"
    r"做吧|干吧|去吧|执行吧|就这么(做|办|定)|以此类推|你决定|你来定|随便|都行|听你的|"
    r"做(推荐|建议|待办|这个|那个|吧)|先做(推荐|建议|待办)|做下(推荐|建议|待办)|做一下(推荐|建议|待办)|"
    r"推荐(的)?(也)?做|待办(全)?做|把(推荐|待办)做(了|掉)|做完(它|这个)|"
    r"然后呢|下一步|接着呢|然后继续|continue|next"
    r")[。！!～~、,，. ]{0,3}$"
)
LOOSE = re.compile(r"(继续|可以|同意|批准|按.{0,6}(做|办)|照.{0,6}(做|办)|做吧|听你的|你决定|没问题|就这(么|样))")
MACHINE = re.compile(r"【(今日必做|运行模式|本次请求|看门狗|23:00|23:40|23:59)|你是(早晨|总管)|夜间收尾|你刚被(看门狗|崩溃)")

def texts(content):
    if isinstance(content, str):
        yield content
    elif isinstance(content, list):
        for c in content:
            if isinstance(c, dict) and c.get("type") == "text":
                yield c.get("text", "")

def sessions_dirs():
    dirs = [os.path.join(HOME, ".pi/agent/sessions")]
    dirs += sorted(glob.glob(os.path.join(HOME, "*/.pi/sessions")))
    dirs += sorted(glob.glob(os.path.join(HOME, "*/*/.pi/sessions")))
    return dirs

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=float, default=0)
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--project", default="")
    a = ap.parse_args()
    cutoff = time.time() - a.days * 86400 if a.days else 0
    per_project = Counter(); samples = defaultdict(list); total = 0
    now = time.time()
    for d in sessions_dirs():
        rel = os.path.relpath(d, HOME)
        proj = "HOME/pi-agent" if rel.startswith(".pi/agent") else rel.split("/")[0]
        if a.project and proj != a.project:
            continue
        for f in glob.glob(d + "/**/*.jsonl", recursive=True):
            mtime = os.path.getmtime(f)
            if mtime < cutoff:
                continue
            try:
                lines = open(f, errors="replace").read().splitlines()
            except OSError:
                continue
            for line in lines:
                if '"role":"user"' not in line and '"role": "user"' not in line:
                    continue
                try:
                    o = json.loads(line)
                except json.JSONDecodeError:
                    continue
                msg = o.get("message") or {}
                if msg.get("role") != "user":
                    continue
                for t in texts(msg.get("content")):
                    s = t.strip()
                    if not s or len(s) > 30 or "\n" in s:
                        continue
                    if MACHINE.search(s):
                        continue
                    if PUSH.match(s) or (len(s) <= 16 and LOOSE.search(s) and "?" not in s and "？" not in s):
                        ts = o.get("timestamp", "")
                        total += 1
                        per_project[proj] += 1
                        if a.list:
                            samples[proj].append(f"{ts[:16]}  {s}  ← {os.path.basename(f)[:28]}")
    print(f"纯推动用户发言总数：{total}" + (f"（近 {a.days} 天）" if a.days else "（全部历史）"))
    for proj, n in per_project.most_common():
        print(f"  {n:5d}  {proj}")
    if a.list:
        for proj in sorted(samples):
            print(f"\n## {proj}")
            for l in samples[proj][-40:]:
                print("  " + l)

if __name__ == "__main__":
    main()
