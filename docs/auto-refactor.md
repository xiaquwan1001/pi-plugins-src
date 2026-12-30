# Auto 插件拆分与公共能力下沉评审

**2026-12-30 · v1 · 评审基线 `6cd98053ec090735844dcc12912b8eff3c65258e`**　[可派发任务清单](auto-refactor-tasks.md) · [公共层边界](common-layer-boundary.md)

**先修两处已复现的问题，再重构。** 下一批任务的检查点在 Taskboard 转交时丢失；在 Auto 先加载的测试宿主中，一次退出会让 Timer 和 BG 各清理两次。两处都能用小改动先修，不必等新公共接口或跨仓协调。其余改动以减少重复决策为目标，前两批不增加 npm 包、工具、独立插件或常驻服务。

本报告评审的是本仓工作树，不是线上安装版本。范围是 [Auto 主包](../pi-auto-unified/pi-auto/README.md)、[Core](../pi-auto-unified/pi-auto-core/README.md)、[Timer](../pi-auto-unified/pi-auto-timer/README.md)、[BG](../pi-auto-unified/pi-auto-bg/README.md)、[Boot](../pi-auto-unified/pi-auto-boot/README.md)、[Lease](../pi-auto-unified/pi-auto-lease/README.md) 及其直接协作方。以下“实测”限离线夹具，其他为设计建议，未实施。

## 1. 两个已复现的问题

### 1.1 下一批交接丢检查点（AU01、AU04）

| 环节 | 实际行为 |
|---|---|
| [Auto 工具](../pi-auto-unified/pi-auto/src/units/session/switch.ts#L185) → [写 marker](../pi-auto-unified/pi-auto/src/units/session/marker.ts#L105) | `off + next` 接受 `taskId`、`checkpoints`；临时目录的文件里两者都在。 |
| [Taskboard 读取](../pi-taskboard/src/core/state.mjs#L584) → [brief](../pi-taskboard/src/core/board.mjs#L244) | `nextMarkerFor` 只返回 `next/todo/human/at/sessionId`，丢掉了两个字段。直接写口还支持 `attempt/stage`，当前投影也未保留。 |
| [Handoff 生成收尾段](../pi-agent-handoff/src/brief-compose.ts#L228) | 正常 CLI 链路能看到下一批正文，看不到检查点证据。只把 CLI 结果里的 `nextMarker` 换成原始落盘记录，证据就能显示。 |

丢失发生在**读取投影**，不是原文件被删，也不是任务板里活跃任务的检查点全部丢失。[写方测试](../pi-auto-unified/pi-auto/test/next-marker.test.mjs#L273)只看落盘，[收尾段测试](../pi-agent-handoff/test/brief-compose.test.mjs#L47)直接构造完整的 CLI 回包，[C29](../tests/contracts/contract-c29.mjs#L14)只冻结旧版九个基础键，所以三者都不能证明字段能穿过真实 CLI。

**先修读方**：补白名单可选字段和跨包回归，保留原来的五个基础展示字段，不把完整磁盘记录、进程身份或任意未知字段透出。**再下沉契约**：拟增 `pi-auto-core/next-marker`，统一状态枚举、类型、字段解析和投影。Auto 持有写入、销账、触发；Taskboard 持有 [严格输入报错](../pi-taskboard/src/core/state.mjs#L185) 与事务；Handoff 持有 [容错展示、未验证优先和截断](../pi-agent-handoff/src/brief-compose.ts#L100)。不改 `version: 1`、旧键集、路径、TTL 或外部 watcher。

### 1.2 同一单元被释放两次（AU02、AU03）

[Auto 主入口](../pi-auto-unified/pi-auto/extensions/pi-auto.ts)在 `session_shutdown` 调用两个端口的 `dispose`；[Timer 入口](../pi-auto-unified/pi-auto-timer/extensions/pi-auto-timer.ts#L52)和 [BG 入口](../pi-auto-unified/pi-auto-bg/extensions/pi-auto-bg.ts#L51)又各自释放。按测试宿主的 Auto → Timer → BG 顺序，单次 `quit` 实测各两次。**这是调用次数证据，不是作业被杀、数据丢失或所有加载顺序都有故障的证据。**

先让注册单元的扩展负责释放，Auto 只释放自己的资源；用加载顺序、独立安装、换实例和退出测试约束。随后把两个入口重复的会话兜底、共享唤醒队列、端口登记和注销收进无宿主依赖的辅助函数。沿用 [启动对齐](../pi-auto-unified/pi-auto-core/src/reconcile.mjs) 和 [共享槽](../pi-auto-unified/pi-auto-core/src/ports.mjs)，不再造一个调度器。启动时的统一编排权与退出时的资源所有权是两件事。

**保留差异**：[Timer](../pi-auto-unified/pi-auto-timer/src/index.ts#L200) 在真正退出时清计时器，换实例保留；[BG](../pi-auto-unified/pi-auto-bg/src/index.ts#L504) 停轮询，不因此结束后台进程。`off` 清场也不等同于 `quit`。两个入口在基线可见的五次非合并变更中均同改，值得共享装配，不值得合并状态机。

## 2. 离线复现

从[插件仓根](../package.json)运行，使用已有 workspace 依赖、Bash 和 Node（实测 v26.13.1）。第一条是原有测试；第二条使用[测试宿主](../pi-auto-unified/pi-auto/test/helpers.mjs)、仓内 Taskboard CLI 和实际收尾段生成函数，Git 事实置空。临时 HOME 和状态随探针清理，不调用模型、真实交接、微信、Hub 或常驻 watcher。

```bash
env -i PATH="$PATH" node --test \
  pi-auto-unified/pi-auto/test/{next-marker,session-start-owner}.test.mjs \
  pi-agent-handoff/test/brief-compose.test.mjs
```

基线 **29 通过、0 失败、0 跳过**。下方是诊断探针，不以退出码代替检查输出；修复任务应把这些观察变成自动断言。

```bash
env -i PATH="$PATH" node --input-type=module <<'JS'
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
const cwd = mkdtempSync(join(tmpdir(), 'auto-review-'));
try {
  Object.assign(process.env, { HOME: cwd, PI_TASKBOARD_STATE: join(cwd, 'board') });
  const { createHost } = await import('./pi-auto-unified/pi-auto/test/helpers.mjs');
  const { listNextMarkers } = await import('./pi-auto-unified/pi-auto/src/units/session/marker.ts');
  const { closingSection } = await import('./pi-agent-handoff/src/brief-compose.ts');
  const { getWaitingUnit } = await import('pi-auto-core');
  const h = createHost({ cwd, reuseDir: join(cwd, 'agent') });
  await h.boot({ reason: 'startup' });
  const calls = { timer: 0, bg: 0 };
  for (const kind of Object.keys(calls)) {
    const unit = getWaitingUnit(kind), dispose = unit.dispose;
    unit.dispose = function (...args) { calls[kind]++; return dispose.apply(this, args); };
  }
  await h.callTool('auto_switch', { action: 'off', next: 'next-item', taskId: 't-1',
    checkpoints: [{ id: 'c1', title: 'verify', status: 'unverified', evidence: 'sample-evidence' }] });
  const [disk] = listNextMarkers();
  let board;
  const brief = closingSection(cwd, (file, args) => {
    if (file !== 'taskboard') return '';
    const raw = execFileSync(process.execPath, [resolve('pi-taskboard/bin/taskboard.mjs'), ...args],
      { cwd, encoding: 'utf8' });
    board = JSON.parse(raw);
    return raw;
  });
  if (!board?.ok || !board.nextMarker || !disk?.checkpoints?.length) throw Error('fixture failed');
  const control = closingSection(cwd, file => file === 'taskboard'
    ? JSON.stringify({ ...board, nextMarker: disk }) : '');
  console.log({ missing: ['taskId', 'checkpoints'].filter(k => !(k in board.nextMarker)),
    next: brief.includes('next-item'), evidence: brief.includes('sample-evidence'),
    control: control.includes('sample-evidence') });
  await h.shutdown('quit');
  console.log(calls);
} finally { rmSync(cwd, { recursive: true, force: true }); }
JS
```

| 观察量 | 评审基线 | 首批修复后要求 |
|---|---|---|
| `missing` | `['taskId', 'checkpoints']` | `[]`，另断言值与证据未变 |
| `next / evidence / control` | `true / false / true` | `true / true / true` |
| 一次 `quit` 的 `timer / bg` 调用次数 | `2 / 2` | `1 / 1`，且确实完成各自清理 |

## 3. 接下来拆什么

### 3.1 计量下沉，不下沉训练策略（AU05）

[JSONL 计数](../pi-session-jsonl/index.mjs#L794) 已经统计顶层调用；[Context Meter](../context-meter/extensions/pi-context-readout.ts#L69) 和 [Auto](../pi-auto-unified/pi-auto/src/units/session/branch.ts#L98) 分别累加 `toolResult.nestedCalls.calls`。尚未证实正常输入下两个读数不同，问题是未来改口径需要改两处。

在 `pi-session-jsonl` 增加 `countSessionActivity(entries)`，返回原始计数及 `nestedToolCalls/allToolCalls`。旧 `countSessionTurns` 的形状、`toolCalls` 和 `totalCalls` 语义不变。只统计已记录调用，不重复算 `details.calls`。分支选择、fork 排除规则沿用现有实现。Context Meter 只展示，Auto 对总数应用策略；未落盘的预检去重和任务识别仍归 Auto。

### 3.2 模型策略先拆决策，再拆宿主适配（AU07、AU08）

[model-policy.ts](../pi-auto-unified/pi-auto/src/units/session/model-policy.ts) 在基线为 645 行。按 `git log --no-merges -20 --name-only --format= 6cd98053 -- pi-auto-unified` 统计，20 次变更中 11 次触及它。已有 [纯预算判据](../pi-auto-unified/pi-auto-core/src/model-policy.mjs#L44)、[分支投影](../pi-auto-unified/pi-auto/src/units/session/branch.ts)、[文案](../pi-auto-unified/pi-auto/src/policy/model-text.ts) 和 [提供方终因](../pi-auto-unified/pi-auto/src/policy/pool-error.ts)，应复用这些实现。

| 拟归属 | 负责 | 不负责 |
|---|---|---|
| `src/policy/model-boundary.ts` | 对[两类事件](../pi-auto-unified/pi-auto/src/units/session/model-policy.ts#L495)的不可变事实作单一决策：不动作、等待提示、交接提醒、继续草稿、纠错草稿 | 不读环境、宿主、历史文件，不发送消息或调用交接 |
| `src/units/session/` 内部分支与来源模块 | 还原活跃路径、提交/拒收、子任务、用户与扩展输入来源 | 不把历史 user 角色当成人工确认，不接管子任务 |
| 同一单元内的请求观察、可选守卫和命令模块 | 观察请求终因、按开关检查、展示状态；宿主适配层执行决策 | 不替网关做最终准入，不重放失败请求 |
| 原策略入口与 [settle](../pi-auto-unified/pi-auto/src/units/session/settle.ts#L118) | 保留主入口、仅策略入口和单一结算权；已排队的交接优先 | 不同时发 steer 和续轮草稿，不回落到第二套 loop |

这次不修改[模型策略默认值与行为](../pi-auto-unified/pi-auto/docs/model-policy.md)。尤其不能把关闭本地守卫误作关闭计数、提醒、请求观察或本地审计字段剥离。以 [SDK 双入口测试](../pi-auto-unified/pi-auto/test/model-policy-sdk.test.mjs)和[结算测试](../pi-auto-unified/pi-auto/test/model-settle.test.mjs)约束拆分；遵守 [C8 分层](../tests/contracts/contract-check.mjs#L519)，纯策略不反向依赖单元。

### 3.3 开机播报归 Boot，开关归 Auto（AU09、AU10、AU13）

[boot-done.ts](../pi-auto-unified/pi-auto/src/units/session/boot-done.ts) 的 262 行包括 CLI 定位、文案、排他认领、超时和失败释放。利用已有 [Boot 依赖](../pi-auto-unified/pi-auto/package.json)，经窄接口移交实现。Auto 在显式收工时提供 `cwd/sessionId/startedAt/note/next`，不等发送完成。微信 outbox 不是 mailbox 通知，不强并到 `pi-notify-core`。

[工具与命令](../pi-auto-unified/pi-auto/src/units/session/switch.ts)共用开关执行流程，保留不同参数和展示。收工与内部清 keepAlive 分开；写 marker 失败不能当成裸 off。旧 `action:"handoff"` 只做退役评估：按[原代码条件](../pi-auto-unified/pi-auto/src/units/session/switch.ts#L126)需要连续 14 天零命中的可信证据。本次未查生产审计，不认定条件已满足。

### 3.4 公共库与外部协议（AU11、AU12）

- **Core 先分读写，不急着拆包。** [现有出口](../pi-auto-unified/pi-auto-core/package.json#L28)中 `/contract` 的判活查询本身只读，但[同时转出了 waiting 写入和清理](../pi-auto-unified/pi-auto-core/contract.mjs#L544)。优先提供 `/waiting`，保留根出口、`/contract`、`/model-policy` 及旧消费者兼容。`/runtime`、`/wake` 先列实际消费者再决定，不以增加出口数为目标。
- **pool-error 先对拍，后决定是否跨仓。** 用脱敏 HTTP、SSE、最终错误和正常文本样本核对 `pool-error v1` 分类、别名和未知值。只考虑共享协议与样本，网关持有路由和重试、Auto 持有观察和续轮。没有双方维护者确认、兼容方案和实际收益，不建 `pool-error-contract` 包，不改邻仓。

## 4. 保持不拆的边界

- 通用 loop、settle、会话开关共用一个会话控制者；不复活独立 Astra Guard，不另发 Night 插件。
- [Handoff](../pi-agent-handoff/README.md) 的换手和 [Peer Agent](../pi-peer-agent/README.md) 的平级拉起不合并。提交成功不等于换手确认，更不等于子任务已授权继承。
- [Lease](../pi-auto-unified/pi-auto-lease/extensions/pi-auto-lease.ts#L37) 优先注册宿主后台工作，HTTP 只是旧宿主回退；不另抽传输、不把 Auto 调度搬进 Hub。
- 业务契约不塞进通用 `pi-plugin-kit`。Auto 仍是现有主入口加 Boot、Lease 两个薄入口；Timer 和 BG 仍可独立使用。重构验收与安装、上线、发布是不同结论。

**实施顺序**：先修复并验证两条跨包链路和计量，再拆模型与开机流程；最后决定哪些公共出口值得长期维护。每批的前置、写入范围、验收与停止条件见[派单清单](auto-refactor-tasks.md)。
