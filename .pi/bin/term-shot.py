#!/usr/bin/env python3
"""term-shot —— 把一条命令的真实终端输出（含 ANSI 颜色）渲染成 PNG，给 README 当样例图。

用法：
  term-shot.py --out docs/demo.png --title "pi-auto status" --cmd "pi-auto status"
  term-shot.py --out x.png --cols 100 --rows 28 --cmd "bash" --keys "npm test" --keys-delay 1.5
  term-shot.py --out x.png --cmd "pi-sub-view --finished latest" --wait 8 --settle 1.5

流程（不建可见窗口）：tmux 脱离会话跑命令 → 轮询 capture-pane 直到输出稳定（--settle 秒内不变）
→ `capture-pane -e` 取带 ANSI 的屏 → 转 HTML → firefox --headless 截图（独立 profile，不碰用户 profile）。

退出码：0 成功；2 参数错；3 输出一直不稳定（超 --timeout）。
"""

import argparse
import html
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

# xterm 256 色前 16 色（tango 风格，暗色主题下对比够）
BASE16 = [
    "#1e1e2e", "#f38ba8", "#a6e3a1", "#f9e2af",
    "#89b4fa", "#cba6f7", "#94e2d5", "#bac2de",
    "#585b70", "#f38ba8", "#a6e3a1", "#f9e2af",
    "#89b4fa", "#cba6f7", "#94e2d5", "#a6adc8",
]
FG = "#cdd6f4"
BG = "#11111b"


def xterm256(n: int) -> str:
    if n < 16:
        return BASE16[n]
    if n < 232:
        n -= 16
        r, g, b = n // 36, (n % 36) // 6, n % 6
        lv = [0, 95, 135, 175, 215, 255]
        return f"#{lv[r]:02x}{lv[g]:02x}{lv[b]:02x}"
    v = 8 + (n - 232) * 10
    return f"#{v:02x}{v:02x}{v:02x}"


class Style:
    __slots__ = ("fg", "bg", "bold", "dim", "italic", "underline", "reverse")

    def __init__(self):
        self.fg = None
        self.bg = None
        self.bold = False
        self.dim = False
        self.italic = False
        self.underline = False
        self.reverse = False

    def copy(self):
        s = Style()
        for k in self.__slots__:
            setattr(s, k, getattr(self, k))
        return s

    def css(self) -> str:
        fg, bg = self.fg, self.bg
        if self.reverse:
            fg, bg = (bg or BG), (fg or FG)
        parts = [f"color:{fg or FG}"]
        if bg:
            parts.append(f"background:{bg}")
        if self.bold:
            parts.append("font-weight:600")
        if self.dim:
            parts.append("opacity:.72")
        if self.italic:
            parts.append("font-style:italic")
        if self.underline:
            parts.append("text-decoration:underline")
        return ";".join(parts)


SGR = re.compile(r"\x1b\[([0-9;:]*)m")
CURSOR_AND_OTHER = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-B]|\x1b[>=]")


def apply_sgr(style: Style, params: str) -> Style:
    if params in ("", "0"):
        return Style()
    codes = [int(x) if x.isdigit() else 1 for x in re.split(r"[;:]", params) if x != ""]
    i = 0
    while i < len(codes):
        c = codes[i]
        if c == 0:
            style = Style()
        elif c == 1:
            style.bold = True
        elif c == 2:
            style.dim = True
        elif c == 3:
            style.italic = True
        elif c == 4:
            style.underline = True
        elif c == 7:
            style.reverse = True
        elif c == 22:
            style.bold = style.dim = False
        elif c == 23:
            style.italic = False
        elif c == 24:
            style.underline = False
        elif c == 27:
            style.reverse = False
        elif 30 <= c <= 37:
            style.fg = BASE16[c - 30]
        elif c == 39:
            style.fg = None
        elif 40 <= c <= 47:
            style.bg = BASE16[c - 40]
        elif c == 49:
            style.bg = None
        elif 90 <= c <= 97:
            style.fg = BASE16[c - 90 + 8]
        elif 100 <= c <= 107:
            style.bg = BASE16[c - 100 + 8]
        elif c in (38, 48):
            target = "fg" if c == 38 else "bg"
            if i + 1 < len(codes) and codes[i + 1] == 5 and i + 2 < len(codes):
                setattr(style, target, xterm256(codes[i + 2]))
                i += 2
            elif i + 1 < len(codes) and codes[i + 1] == 2 and i + 4 < len(codes):
                r, g, b = codes[i + 2], codes[i + 3], codes[i + 4]
                setattr(style, target, f"#{r:02x}{g:02x}{b:02x}")
                i += 4
        i += 1
    return style


def ansi_to_html(text: str) -> str:
    out = []
    style = Style()
    pos = 0
    for m in SGR.finditer(text):
        chunk = text[pos:m.start()]
        chunk = CURSOR_AND_OTHER.sub("", chunk)
        if chunk:
            out.append(f'<span style="{style.css()}">{html.escape(chunk)}</span>')
        style = apply_sgr(style, m.group(1))
        pos = m.end()
    tail = CURSOR_AND_OTHER.sub("", text[pos:])
    if tail:
        out.append(f'<span style="{style.css()}">{html.escape(tail)}</span>')
    return "".join(out)


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def capture(args) -> str:
    session = f"term-shot-{os.getpid()}"
    size = ["-x", str(args.cols), "-y", str(args.rows)]
    # 命令跑完就 exit 的话 tmux 会话会跟着消失 ⇒ 拿不到已输出的屏。
    # 让 pane 最后停在 sleep 上（不往屏上加任何东西），capture 后直接 kill。
    shell_cmd = args.cmd if args.keys else f"{{ {args.cmd}\n}} 2>&1; exec sleep 86400"
    start = ["tmux", "new-session", "-d", "-s", session, *size, "--", "bash", "-lc", shell_cmd]
    r = run(start)
    if r.returncode != 0:
        sys.stderr.write(f"tmux 起不来：{r.stderr}\n")
        sys.exit(3)
    try:
        # 等首屏
        deadline = time.time() + args.timeout
        last = None
        stable_since = None
        sent = False
        while time.time() < deadline:
            time.sleep(0.25)
            if args.keys and not sent and time.time() >= deadline - args.timeout + args.keys_delay:
                for line in args.keys.split("\n"):
                    line = line.strip("\n")
                    if line == "<esc>":
                        run(["tmux", "send-keys", "-t", session, "Escape"])
                    elif line.startswith("<wait:"):
                        time.sleep(float(line[6:-1]))
                    elif line:
                        run(["tmux", "send-keys", "-t", session, line, "C-m"])
                        time.sleep(0.4)
                sent = True
            cur = run(["tmux", "capture-pane", "-e", "-p", "-t", session]).stdout
            if cur == last and cur.strip():
                stable_since = stable_since or time.time()
                if time.time() - stable_since >= args.settle and (sent or not args.keys):
                    break
            else:
                stable_since = None
            last = cur
        else:
            if not last:
                sys.stderr.write("超时且没有输出\n")
                return ""
        text = run(["tmux", "capture-pane", "-e", "-p", "-t", session]).stdout
        return text.rstrip("\n")
    finally:
        run(["tmux", "kill-session", "-t", session])


def render(text: str, title: str, out: str, args) -> None:
    body = ansi_to_html(text)
    dots = '<span style="color:#f38ba8">●</span> <span style="color:#f9e2af">●</span> <span style="color:#a6e3a1">●</span>'
    # 宽度钉成 cols 个字符宽：capture-pane 已按 cols 折行，长行不得溢出窗口票
    doc = f"""<!doctype html><html><head><meta charset="utf-8"><style>
html,body{{margin:0;background:{BG}}}
.win{{display:inline-block;width:calc({args.cols}ch + 34px);border-radius:10px;overflow:hidden;border:1px solid #313244}}
.bar{{background:#181825;padding:7px 12px;font:12px/1.2 -apple-system,'Noto Sans',sans-serif;color:#7f849c;display:flex;gap:10px;align-items:center}}
.bar .t{{color:#bac2de}}
pre{{margin:0;padding:14px 16px;background:#1e1e2e;color:{FG};
     font:13px/1.45 'Noto Sans Mono CJK SC','DejaVu Sans Mono',monospace;
     white-space:pre;tab-size:4}}
</style></head><body><div class="win">
<div class="bar">{dots}<span class="t">{html.escape(title)}</span></div>
<pre>{body}</pre></div></body></html>
"""
    tmp = tempfile.mkdtemp(prefix="term-shot-")
    html_path = os.path.join(tmp, "shot.html")
    with open(html_path, "w", encoding="utf-8") as f:
        f.write(doc)
    prof = os.path.join(tmp, "prof")
    os.makedirs(prof, exist_ok=True)
    os.makedirs(os.path.dirname(os.path.abspath(out)) or ".", exist_ok=True)
    raw = os.path.join(tmp, "raw.png")
    # 视口给得够大（cols/rows 上限内），截图后按非背景像素裁切：不靠猜字宽
    win_w = min(4000, args.cols * 18 + 120)
    win_h = min(3000, max(200, (len(text.split("\n")) + 3) * 30 + 120))
    r = run(
        [
            "firefox", "--headless", "-no-remote", "-profile", prof,
            "--screenshot", raw, f"--window-size={win_w},{win_h}", f"file://{html_path}",
        ],
        timeout=90,
    )
    if not os.path.exists(raw):
        sys.stderr.write(f"截图失败：{r.stdout}\n{r.stderr}\n")
        sys.exit(4)
    try:
        from PIL import Image  # type: ignore

        img = Image.open(raw).convert("RGB")
        bg = (0x11, 0x11, 0x1b)
        diff = Image.new("RGB", img.size, bg)
        from PIL import ImageChops  # type: ignore

        mask = ImageChops.difference(img, diff).convert("L").point(lambda v: 255 if v > 3 else 0)
        box = mask.getbbox()
        if box:
            x0, y0, x1, y1 = box
            img.crop((0, 0, min(img.width, x1 + 1), min(img.height, y1 + 1))).save(out)
        else:
            img.save(out)
    except ImportError:
        shutil.move(raw, out)
    shutil.rmtree(tmp, ignore_errors=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--title", default="")
    ap.add_argument("--cmd", required=True)
    ap.add_argument("--cols", type=int, default=104)
    ap.add_argument("--rows", type=int, default=30)
    ap.add_argument("--keys", default="")
    ap.add_argument("--keys-delay", type=float, default=1.2)
    ap.add_argument("--settle", type=float, default=0.8)
    ap.add_argument("--timeout", type=float, default=30.0)
    ap.add_argument("--echo", action="store_true", help="同时把纯文本打到 stderr（核对内容用）")
    args = ap.parse_args()
    if not shutil.which("tmux") or not shutil.which("firefox"):
        sys.stderr.write("需要 tmux 与 firefox\n")
        return 2
    text = capture(args)
    if args.echo:
        sys.stderr.write(text + "\n")
    # 去掉尾部空行（tmux 会给满一行）
    lines = [l.rstrip() for l in text.split("\n")]
    while lines and not lines[-1]:
        lines.pop()
    render("\n".join(lines), args.title or args.cmd, args.out, args)
    print(os.path.abspath(args.out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
