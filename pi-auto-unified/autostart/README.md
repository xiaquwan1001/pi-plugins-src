# 按目录自启 Pi（Linux / systemd --user）

启动器只读一份目录清单，给每个项目开一个新的 Pi TUI，不恢复旧 UUID、不改全局开关、不调用 Hub。需要 Node、tmux、Pi 和已加载的 `pi-auto-unattended`（≥ 8.0.1）、`pi-agent-handoff`。先手动进入项目确认信任、模型和登录状态；安装脚本不升级插件，不代答信任提示。

## 三步配置

1. 在本目录执行 `sh install.sh`。它只复制启动器、用户单元和缺失的示例清单，不启动服务。编辑 `~/.config/pi-auto/workspaces`（设置了 `XDG_CONFIG_HOME` 时改用该目录）。一行一个可信目录，支持空格，不加引号、不展开 shell 变量。空行和 `#` 注释忽略，按真实路径去重。默认空清单。

   ```text
   ~/projects/one
   /srv/project two
   ```

2. 在每个项目准备首轮任务。长期入口：把任务说明写入项目的 `WORK.md`，在 `.pi/boot/pointers` 写一行 `WORK.md`；一次性任务：用 `/boot-inbox set 任务内容` 写入 `.pi/boot/INBOX.md`（24 小时内有效，认领后归档）。没有有效简报只开终端，不发模型请求。详见[开机简报](https://github.com/xiaquwan1001/pi-plugins-src/tree/main/pi-auto-unified/pi-auto-boot#readme)。

3. 预览目录并启用下次自启（不立刻跑任务）：

   ```sh
   node ~/.local/lib/pi-auto-start/start.mjs --dry-run
   systemctl --user daemon-reload
   systemctl --user enable pi-auto-start.service
   ```

   用户管理器默认在登录时启动；若要未登录就开机运行，先确认 `loginctl show-user "$USER" -p Linger` 为 `yes`，且届时家目录、模型授权和网络可用。需要现在运行时才执行 `systemctl --user start pi-auto-start.service`。

## 运行和收工

- 仅新开的进程设置 `PI_BOOT=1 PI_AUTO_DEFAULT_ON=1 PI_AUTO_LOOP=on PI_AUTO_HANDOFF=auto`。`PI_AUTO_WECHAT_CLI=/dev/null` 禁用收工外发。计时器或后台任务等待时不空转；已排队的交接优先于续轮，到交接线可自动换手。手动打开同目录不受影响。
- `journalctl --user -u pi-auto-start.service -b` 查看目录与会话名，`tmux -L pi-auto-start ls` 查看存活终端，`tmux -L pi-auto-start attach -t 会话名` 接入。`/auto off` 结束续轮；退出 Pi 关闭该终端。重复运行只跳过同一私有 tmux 中的同名会话，不检测其他终端或 Hub，请勿并行安排同一任务。
- 清单有坏路径时整批不启动，先用 `--dry-run` 排查。服务只在用户管理器启动时跑一次，不监视文件。改清单对下次启动生效；`systemctl --user disable pi-auto-start.service` 取消自启。勿用 restart 刷新清单：停止单元可能同时结束其中的工作会话。

验证：在[源码仓库的启动器目录](https://github.com/xiaquwan1001/pi-plugins-src/tree/main/pi-auto-unified/autostart)运行 `node --test *.test.mjs`（仓库开发依赖，隔离临时目录、真实 tmux 和 Pi SDK，模型响应为本地脚本），`systemd-analyze --user verify pi-auto-start.service` 检查单元。
