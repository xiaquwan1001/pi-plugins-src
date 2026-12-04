# pi-wechat-assistant-plus

给 [`pi-wechat-assistant`](https://github.com/shenjiecode/pi-wechat-assistant)（微信里接着聊 pi）加的一层**本地增强**，以独立插件形式发布：**上游包照常由 npm 自动更新**，本层只在装载时按符号套补丁，探测不到就降级为跑原版并在 `/wechat-plus status` 里标出。

不 fork、不改上游源码、不需要每次更新现场修补。

## 装什么

```bash
pi install npm:pi-wechat-assistant-plus
```

依赖会自动带上 `pi-wechat-assistant`（`^1.0.1`），所以**不要再单独安装上游包**——否则两个扩展会各注册一次 `/wechat`。装之前把 settings 里的上游条目去掉。

## 它加了什么

| 能力 | 上游 1.0.1 行为 | 本层 |
|---|---|---|
| 文本分片上限 | 800 字符 | **4000**（与微信官方渠道插件同口径），可配 |
| 发送节流 | 无 | 相邻主动消息按「发起时刻」间隔 1000ms（不阻塞在途 outbox），可配 |
| 发送重试 | 仅 `ret=-2` 不带 token 重试一次 | 另加 **HTTP 5xx** 重试 3 次；`-2` 仍交上游 outbox 补发，网络超时不重试 |
| 长轮询僵死 | 上游自带 40s 请求超时，但缺兜底 | **70s 看门狗**：超时先 **abort 底层请求**（避免被放弃的响应继续推进游标导致消息已读丢失），再按 1/2/4s 退避重发，次数进健康台账 |
| `-14` 会话失效 | 立即停桥 | 先按 **30/60/120s** 自愈重试，用尽才停桥并提示重新扫码 |
| 上线提示 | 无 | 桥接启动向微信推一条含 `/help` 的提示（可关） |
| 中文别名 | 无 | 裸发「状态」「停止」「新建」「改名」… 等价于对应命令（**裸词只认中文**；英文 `new/stop/help` 需带 `/`，避免聊天误触） |
| 未知斜杠命令 | 静默转给模型 | 回「未知命令」提示；路径/URL 类输入仍放行给 Agent |
| 连接健康 | 无 | `轮询成功时间 / 僵死中断次数 / -14 重试次数 / 最近错误` |

## 命令

```
/wechat-plus                    状态：补丁是否生效、上游版本、设置、连接健康
/wechat-plus config chunk 4000          文本分片上限（200–4000）
/wechat-plus config send-interval 1000  发送间隔（0–10000 ms）
/wechat-plus config send-retries 3      5xx 重试次数（0–10）
/wechat-plus config startup-hint off    关闭上线提示
/wechat-plus show               打印 config.json 中的增强层字段
```

设置写进上游同一个 `config.json`（上游会保留未知字段），所以升级/回退都不需要迁移；环境变量**优先于** config.json：`PI_WECHAT_TEXT_CHUNK_LIMIT`、`PI_WECHAT_SEND_INTERVAL_MS`、`PI_WECHAT_SEND_MAX_RETRIES`、`PI_WECHAT_STARTUP_HINT=off`、`PI_WECHAT_POLL_STALL_TIMEOUT_MS`。

`/wechat-plus status` 会**从磁盘读** `config.json`（不依赖上游的同步缓存），装载后立刻查也是真实值；停桥时 `pauseSending` 会先等节流队列排空，不会把已排队的回复丢掉。

## 原理（为什么不 fork）

pi 的扩展加载器用 `moduleCache: false` 且每个扩展一个 jiti 实例，两个扩展之间**没有共享模块实例**，所以「另一个扩展改上游内部」行不通。本包因此把上游作为 npm 依赖，在**自己的** jiti 图里同步加载它，对模块导出对象 / 类原型套补丁，再把上游的 extension factory 交给 pi：

```
pi → 本包 index.ts（同步）
     ├─ createJiti() 加载 node_modules/pi-wechat-assistant/src/**
     ├─ 打补丁：message.splitAndFilterMarkdown、WeixinClient.prototype.{sendText,sendFile,sendImage,getUpdates,notifyStart}、remote-commands.handleRemoteCommand
     └─ 调用上游 factory(pi) + 注册 /wechat-plus
```

上游重构导致某个符号改名时：该补丁标红、桥接按原版继续跑，不会启动失败。

## 开发

```bash
npm install
npm run check     # tsc --noEmit + vitest（16 项：纯函数 + 真实上游模块图 + 按 pi 方式装载入口）
```

发布：`npm publish`（首次需要 `npm login`）。

## License

MIT。上游 `pi-wechat-assistant` 版权归其作者（shenjiecode）；本包只包含补丁层代码，不重分发上游源码。
