# 跨天 / 会话没开时的「到点提醒」

pi-auto 1.0 不做进程托管：会话不在跑的时候没有任何东西能「叫醒」它。要按时间给某个项目递一句话，
用 **systemd user timer + `mailbox-send`**（`pi-mailbox` 自带 CLI），不需要写代码。

## 前置（这两条不成立，单元会「准时触发但静默不投递」）

1. **装了提供 `mailbox-send` 的包**：`pi install npm:pi-mailbox`（或 `npm i -g pi-mailbox`）。
2. **`mailbox-send` 在 unit 自己的 PATH 里**：`command -v mailbox-send` 有输出，且那个目录出现在
   `systemctl --user show-environment | grep '^PATH='` 里。systemd --user 的 PATH 常常不含
   `~/.npm-global/bin`、`~/.local/bin` 这类用户级 npm 全局目录；不在就
   `systemctl --user set-environment PATH=…`，或把下面三处 `mailbox-send` 换成
   `command -v mailbox-send` 打出的绝对路径。

所以本文一律写 `mailbox-send`（PATH 查找），**不写某个固定的 `bin/` 路径** —— 那种路径在这台机器上可能是
手工软链，换一台机器就不存在了。

## 一条命令（临时/一次性）

```bash
# 90 分钟后给 ~/myproj 的会话递一句（会话不在就丢弃）
systemd-run --user --on-active=90m --unit=pi-auto-once \
  mailbox-send -C ~/myproj "到点了：继续推进手头这单"

# 每天 07:40（Persistent=true 会补跑错过的那次；不想补跑就别加）
systemd-run --user --on-calendar='*-*-* 07:40:00' --timer-property=Persistent=true \
  --unit=pi-auto-morning \
  mailbox-send -C ~/myproj "晨间任务：按 AGENTS.md 继续推进；收工 auto_switch off"
```

查看/取消：

```bash
systemctl --user list-timers 'pi-auto-*'
systemctl --user stop pi-auto-morning.timer
```

## 固定 unit（长期）

`~/.config/systemd/user/pi-auto-morning.service`：

```ini
[Service]
Type=oneshot
ExecStart=mailbox-send -C %h/myproj "晨间任务：按 AGENTS.md 继续推进；收工 auto_switch off"
```

`~/.config/systemd/user/pi-auto-morning.timer`：

```ini
[Timer]
OnCalendar=*-*-* 07:40:00
Persistent=true
[Install]
WantedBy=timers.target
```

```bash
systemctl --user daemon-reload && systemctl --user enable --now pi-auto-morning.timer
```

## 排障

- **单元跑了但一句都没投进去（静默失败）**：先看 journal —— `journalctl --user -u pi-auto-morning.service`
  （`systemd-run` 起的一次性单元看 `journalctl --user -u pi-auto-once`）。`203/EXEC` 或
  `No such file or directory` 就是 `mailbox-send` 不在该 unit 的 PATH 里，回到开头「前置」第 2 条。
- **投不进去**：`mailbox-send --list` 看有没有在线会话（presence 心跳 90s 过期）；
  `mailbox-send -C <目录> -n "文本"` 是干跑，只打印会投给谁。
- **会话在但没反应**：pi-mailbox 默认 `steer`（下一个窗口插入）；要等这一轮干完用 `--follow-up`。
- **投递记录**：`<agent dir>/mailbox/logs/delivered.log`；过期件在 `expired.log`。
- **一次性任务别用 `Persistent=true`**：机器隔天开机会把几天前的任务补跑出来。
