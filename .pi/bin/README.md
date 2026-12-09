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

## demo-shots.sh —— 6 张 `docs/demo.png` 的重生成清单

各包的 README 截图（`{context-meter,pi-agent-handoff,pi-file-write-guard,pi-mailbox,pi-wechat-gateway,web-search}/docs/demo.png`）
全部用 `demo-shots.sh` 重生成：它起一个**消毒环境**（`HOME=/tmp/pi-demo-home`、`TMPDIR` 同根、
`env -i` 只留 `PATH/HOME/TMPDIR/LANG/TERM`，本机的 `PI_*`/代理/keyring 一个都不带进去），agentDir 里只装被测本包 +
一份中性 `models.json`（provider `demo` / 模型 `demo-model`），TUI 截图里的模型回复来自一个本地假模型
（`127.0.0.1` 上的最小 OpenAI 兼容 SSE 服务，固定回 `ready`）。

```bash
bash .pi/bin/demo-shots.sh                 # 6 张全重生 + OCR 自检（命中真实家目录/私有池名就报错退出）
bash .pi/bin/demo-shots.sh pi-mailbox      # 只重生一张
```

判据（与本轮硬编码审计门的 `A:png-ocr` 同一组）：OCR 全文不得出现 `/home/`、真实用户名、
`pi-plugins`、私有 pool 名、未发布第三方扩展名、`wxid_`。所以**不要手改这几张图**，改法只有两选：改命令/改文案后重跑本脚本。
