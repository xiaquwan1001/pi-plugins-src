# 怎么验 pi-reload-queue

三层：纯状态机单测 → 装配层单测（假 pi 宿主）→ 真 pi 进程的注册面。

## 1. 静态与单测

```bash
cd pi-reload-queue
npm run typecheck && npm run test && npm run check
```

- `typecheck`：`tsc --noEmit -p tsconfig.json`，继承仓根 `tsconfig.json`（strict + nodenext）。
  需要仓根 `node_modules` 里的 `typescript` 与 `@earendil-works/pi-coding-agent`（只用于类型）。
- `test`：`node --test 'test/*.test.mjs'`，Node 原生 TS type-stripping 直接 import 包内 `.ts`，不引入任何依赖。
  - `test/queue.test.mjs`（5 条）：忙时登记、重复请求去重、settled 只 fire 一次、fire 后可重新登记。
  - `test/pi-reload-queue.test.mjs`（20 条）：把 `extensions/pi-reload-queue.ts` 装到假 pi API 上，
    断言命令/别名/快捷键/工具注册面（含 `exposure === "deferred"`）、空闲立即 reload、忙时只提示一次、
    settled 恰好派发一条命令、`aborted` 照旧兑现、两种 reload 抛错降级、`session_start`/`session_shutdown`
    归零与「不再自动改 active 工具面（无 session_start 自动激活）」、快捷键委托、ctx 失效时不死、正常路径审计落盘。
- `check`：`node --input-type=module -e "await import('./extensions/pi-reload-queue.ts')"`。
  扩展对 SDK 只有 `import type`（运行时被剥掉），所以**没有 node_modules 也能过**。

## 2. 真 pi 进程（端到端，注册面）

```bash
cd pi-reload-queue
node docs/rpc-commands-check.mjs "$PWD/extensions/pi-reload-queue.ts"
```

脚本做的事：起 `pi --mode rpc --no-session --no-extensions --no-mcp --offline -e <入口>`，
往 stdin 写 `{"id":"e2e-1","type":"get_commands"}`，从 stdout 的 JSONL 里取
`response.command === "get_commands"`，断言 `reload-later` 与 `rl` 都在 `data.commands` 里，然后 SIGTERM。

退出码：`0` = 两个命令名都可见；`1` = 缺失 / 启动失败 / 60s 超时；`2` = 用法错误。
成功输出形如：

```
commands visible: 79
reload-later/rl: both visible
```

**没做的部分**：忙时（streaming）到 settled 的自动 reload 整链需要在真进程里起一轮模型调用
（要 provider/配额），因此只用装配层单测覆盖；RPC 也拿不到「底栏 `reload queued`」这类交互渲染。
这里如实标注，不当作已验证。

## 3. 手动复核（交互模式）

1. 在装了本包的会话里发一条会跑一阵的请求（长命令 / 长回答）。
2. 流式期间敲 `/reload-later`：底栏出现 `reload queued`，并弹「已排队：本轮结束后自动 reload」。
   再敲一次 `/rl`：**不会**重复提示（去重）。
3. 本轮结束：pi 自动进入原生 `Reloading keybindings, extensions, skills, prompts, themes, and context files...`。
4. 空闲时敲 `/reload-later`：立刻 reload，不出现排队提示。
