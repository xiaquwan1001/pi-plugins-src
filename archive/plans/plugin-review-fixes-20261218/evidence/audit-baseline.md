# 审计基线（2026-12-18，来自 ~/.local/state/plugin-review/latest.md 首轮干净跑）

- 包数 16；30d 有信号 12；零信号 4（pi-undo/pi-plugin-kit/pi-hub-status/mcp-stdio-server）。
- 结构门 check-portability 16/16 0 problem。
- 建议：P1=1 P2=10 P3=2。
- P1：pi-file-write-guard 30d 拦截 1331（bash_mutation:sed_inplace×382、not_read×280、bash_mutation:redirect×243）。
- P2 文档主题缺口：pi-session-integrity/pi-mailbox/pi-auto/pi-hub-status/pi-peer-agent（troubleshoot）、pi-undo/pi-reload-queue（env）、pi-plugin-kit（limits,troubleshoot）、pi-plugins-ecosystem（env,limits,troubleshoot）。
- P2 遥测缺口：pi-reload-queue（有 reload_runtime 调用但无账本事件）。
- P3 盲区：pi-undo、pi-hub-status（仅斜杠命令/无账本）。
- 已知噪声（待 lane B 修）：systemd 服务并发/慢机器下 check-portability 超时/失败被刷成 16 条 per-pkg P2。
