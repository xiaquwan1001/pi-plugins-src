# pi-hub-status

`/hub`：把本机 [pi-hub](https://github.com/xiaquwan1001/pi-hub)（HTTP+SSE 会话后端）的当前状态摊成两行给人看。
**只读**：读 hub 的 `listen.json`、打一次 `GET /v1/health`，除此之外不写任何文件、不改设置、不建会话、不挂号事件。

```bash
pi install npm:pi-hub-status
```

```
/hub
→ hub v0.26.1 · 活会话 1/3 · 监听 0.0.0.0:7009 · TLS 开
  地址 https://0.0.0.0:7009/
  运行 12.4 h · 空闲回收 10 min · 写保护 owner · pi 1.9.1
```

hub 没在跑时只有一句提示 + 下一步（`systemctl --user status pi-hub` / `npm i -g pi-hub-server`），不影响会话其它行为。

## 地址怎么定

与 hub 自己的 `src/listen.mjs` **同一优先级**（插件侧看不到 flag 层，所以从 env 起）：

```
PI_HUB_HOST / PI_HUB_PORT（env） > ~/.config/pi-hub/listen.json > 回环地址 + 默认端口 6768
```

`PI_HUB_CONFIG_DIR` 覆盖配置目录（多实例/测试用）。默认地址是 hub 自己的默认值（`127.0.0.1` + `6768`）。`listen.json` 读坏了按「这一层不提供」处理，退到下一层，不报错。

**为什么不用 hub 的自报地址做唯一真源**：`listen.json` 可能是旧的（systemd 的 `PI_HUB_HOST` 会盖掉它），
所以在线时优先显示 `/v1/health.listen`（真实绑定值），拿不到才退回解析结果。

## 边界（刻意做薄）

- 一个命令、无工具、无事件钩子；没有模块级状态，没有缓存文件。
- 3 秒超时（`AbortSignal.timeout`）：Tailscale/反代地址挂住时不会把会话卡住。
- **不做**配对、开关服务、重启 hub、拉会话列表 —— 那些是 hub CLI（`pi-hub status|start|restart`）的事，
  插件侧重复实现就是两份语义。

## 开发

```bash
npm run validate    # node --test + 扩展装配 smoke
npm run typecheck
```

测试把扩展装到假 pi API + 假 `fetch` 上：断言打的是哪个 URL、hub 挂了说什么、以及「除 `listen.json` 外目录里不长新文件」。
