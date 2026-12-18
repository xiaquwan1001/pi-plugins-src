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

## 环境变量

| 变量 | 默认 | 关掉 / 改法 |
| --- | --- | --- |
| `PI_HUB_HOST` | 不设（退到 `listen.json` 的 `host`，再退到 `127.0.0.1`） | 设成 hub 实际绑定的主机名/IP；设了 env 这一层就压过 `listen.json`，删掉变量即回落 |
| `PI_HUB_PORT` | 不设（同上，最终默认 `6768`） | 设成 hub 实际端口（1–65535 的整数）；`0` / 空 / 非整数/超范围的值当未设，退到下一层 |
| `PI_HUB_CONFIG_DIR` | 不设 = `<env.HOME 或系统家目录>/.config/pi-hub` | 指向别的目录以读另一个实例的 `listen.json`（多实例/测试）；删掉变量回到默认 |

三者都只影响「去哪问」和「读哪份 `listen.json`」，本包本身**没有开关**：它是一条只读命令，不想用就卸载/禁用本包。
`PI_HUB_HOST` + `PI_HUB_PORT` 只设一个也算命中 env 层，另一个从 `listen.json`/默认补。

`PI_HUB_CONFIG_DIR` 覆盖配置目录（多实例/测试用），解析走 `pi-hub-client#hubConfigDir`：`PI_HUB_CONFIG_DIR`（trim 后非空）> `env.HOME`（trim 后非空）下 `.config/pi-hub` > `os.homedir()` 下 `.config/pi-hub`。默认地址是 hub 自己的默认值（`127.0.0.1` + `6768`）。`listen.json` 读坏了按「这一层不提供」处理，退到下一层，不报错。

**为什么不用 hub 的自报地址做唯一真源**：`listen.json` 可能是旧的（systemd 的 `PI_HUB_HOST` 会盖掉它），
所以在线时优先显示 `/v1/health.listen`（真实绑定值），拿不到才退回解析结果。

## 边界（刻意做薄）

- 一个命令、无工具、无事件钩子；没有模块级状态，没有缓存文件。端点与配置目录解析复用 `pi-hub-client`（`resolveHubTarget` 与 `hubConfigDir`），不在这里再写一份。
- 3 秒超时（`AbortSignal.timeout`）：hub 挂在反代/隧道地址后面、那个地址不回应时，不会把会话卡住。
- **不做**配对、开关服务、重启 hub、拉会话列表 —— 那些是 hub CLI（`pi-hub status|start|restart`）的事，
  插件侧重复实现就是两份语义。

## 排障（失败看哪里）

- **唯一输出面是 `/hub` 的那两行**（`ctx.ui.notify`）：本包不写任何日志/状态文件，所以没有别的证据面。
- **hub 没应答**：文案直接带「试过的 URL + 地址来源（`env` / `listen.json` / `default`）+ 实测错误」，
  并给出下一步：`systemctl --user status pi-hub` / `pi-hub status`；没装就 `npm i -g pi-hub-server`。
- **地址对不对**：按上文「地址怎么定」三层回退（env > `listen.json` > 默认）。`listen.json` 读坏了按
  「这一层不提供」处理（不报错，退下一层）；在线时以 `/v1/health` 自报的 `listen` 为准
  （systemd 的 `PI_HUB_HOST` 会盖掉 `listen.json`，所以文件可能是旧的）。
- **挂了很久才出结果**：`fetch` 带 `AbortSignal.timeout(3000)` 三秒超时，超时也是一条「没应答」提示，不会卡住会话。
- 已知限制：见上一节「边界（刻意做薄）」。

## 开发

```bash
npm run validate    # node --test + 扩展装配 smoke
npm run typecheck
```

测试把扩展装到假 pi API + 假 `fetch` 上：断言打的是哪个 URL、hub 挂了说什么、以及「除 `listen.json` 外目录里不长新文件」。
