# .pi/tools —— 项目内小工具

## term-shot.py —— 把真实终端输出渲染成 PNG

给各插件的 README 出「实机截图」用的统一入口。流程：**tmux 脱离会话跑命令 → `capture-pane -e` 取带 ANSI
的屏 → 转 HTML（自带 ANSI/SGR 解析，含 256 色/truecolor）→ 无头 Firefox 截图 → 按非背景像素裁切**。
不建可见窗口（不碰 `:0`），每次用独立 Firefox profile，不打扰正在跑的浏览器。

```bash
.pi/bin/term-shot.py --out repo/docs/demo.png --title "pi-auto plan list" \
  --cmd "pi-auto plan list; echo; pi-auto status" --cols 100 --rows 26

# 交互式 TUI（pi 自己的 /context 这类命令）：<wait:N> 秒、<esc> 单独发 Escape
.pi/bin/term-shot.py --out /tmp/x.png --title "pi — /context" \
  --cmd "pi --no-session -n shot" \
  --keys "<esc>
<esc>
<wait:10>
/context" --keys-delay 8 --settle 2 --cols 110 --rows 24 --echo
```

- `--echo` 把纯文本也打到 stderr，核对内容用（图里的就是这段）。
- 选项：`--settle`（输出稳定多久算画完）、`--timeout`、`--keys-delay`（命令起来多久后开始敲键）。
- 依赖：tmux、firefox、python3（PIL 只在裁切时用；缺了就整屏输出）。ANSI/SGR 解析是脚本自带的，不依赖 pygments/aha。
- 命令自己退出会让 tmux 会话消失 ⇒ 脚本自动在命令后挂 `sleep`，capture 完再 kill。
