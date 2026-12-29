# Astra guard 侵入面审查（2026-12-29）

**当前行为**：[本地守卫默认关闭](../pi-auto-unified/pi-auto/docs/model-policy.md#可选的本地守卫)，不再因历史命中而取消请求、吞新输入或拒绝回退。即使显式启用守卫，无摘要导航仍由宿主处理。以下审查记录为历史行为。

**8.1.6 更新**：[策略入口](../pi-auto-unified/pi-auto/src/units/session/model-policy.ts)已取消本地流程硬拦。交接、任务状态、混批和重复派发只提示，普通树/分叉不再弹确认，普通压缩不取消，切出模型不强制切回。提交仍抑制原路径自动续轮，不阻断新输入的工具。风险摘要和恢复确认、敏感内容、实际请求终止、必载注册仍有保护。工具提交、审计换手和子任务授权是三种不同的证据，详见[旧父续聊和核查](../pi-auto-unified/pi-auto/docs/model-policy.md#交接后在哪个会话继续)。SDK 四种装载组合均覆盖提交后原会话 RPC 与重载，未实际派发或唤醒旧父。

下文保留 **8.1.5 及以前** 的对照结果。审查对象是 [独立版 0.4.0](https://github.com/xiaquwan1001/pi-plugins-src/blob/deb676c7/pi-astra-guard/extensions/pi-astra-guard.ts)（下称旧版）和 [Auto 8.1.4 的策略入口](https://github.com/xiaquwan1001/pi-plugins-src/blob/dd9a8b04/pi-auto-unified/pi-auto/src/units/session/model-policy.ts)（下称 Auto，8.1.5 只换首轮文案）。独立包在 `d0506390` 并入 Auto，`db72ae28` 删除。旧版与 Auto 都不只是底栏插件。默认受控模型见[内置配置](../pi-auto-unified/pi-auto/resources/model-policy.json)。以下是代码审查和离线钩子复现，不是对网关限制、计费或泄漏的判定。

## 已修复，勿按旧故障处理

| 触发与后果 | 修复与边界 |
|---|---|
| **高**：旧版 180–196、223–233、277–292 把本地估算当准入。助手或拟调用达到 100、窗口用尽时，输入被 `handled`，请求尝试 `abort`，工具（包括交接）可能执行前就被挡。并行整批先入历史，加上嵌套预检，可能在预想的第 100 次之前就停。旧版 15、106–109 还将网关上下文/会话限额算作分支停工。 | [8.1.3](https://github.com/xiaquwan1001/pi-plugins-src/commit/77dfad99)：本地上限只抑制额外提醒和续轮，网关限额只中断当轮。78 轮、78 次、180,000 tokens 是收尾预警，不是本地拒绝请求的门槛。首轮提示也不是准入代码。 |
| **高**：旧版 [分支投影 65–98](https://github.com/xiaquwan1001/pi-plugins-src/blob/deb676c7/pi-astra-guard/src/branch.ts#L65-L98) 从历史恢复交接失败，入口 101–128、282 把拒收等同停工。新消息甚至重载后，普通诊断工具仍可能全被拦。 | [8.1.4](https://github.com/xiaquwan1001/pi-plugins-src/commit/dd9a8b04)：拒收当轮允许核查，不重交、不派发；新 user 解除拒收限制。同分支不自动重复草稿。**成功提交**仍会挡原会话工具，提交不证明对端已经接手。 |

## 8.1.5 时的干预（按用户影响排序）

| 影响 | 触发、实际效果及边界 | 建议 |
|---|---|---|
| **高：输入消失、分支难恢复** | 旧版 180–196、386–415；[Auto 240–256](https://github.com/xiaquwan1001/pi-plugins-src/blob/5716354e/pi-auto-unified/pi-auto/src/units/session/model-policy.ts#L240-L256)、[476–505](https://github.com/xiaquwan1001/pi-plugins-src/blob/5716354e/pi-auto-unified/pi-auto/src/units/session/model-policy.ts#L476-L505)。当前输入命中高风险或不兼容附件时直接 `handled`，仅空编辑器的交互 TUI 尝试回填安全文字；不恢复附件、排队稿或 RPC。单次输入拒绝不等于锁分支。但工具参数、上下文、请求或[提供方终因](../pi-auto-unified/pi-auto/src/policy/pool-error.ts) 触发凭据风险、模态不支持或内容拒绝后，`blocked` 连新的安全输入也拦。树/分叉可能需确认；风险摘要、风险或不完整的恢复目标会取消，无确认 UI 时 `blocked` 连完整目标也取消。 | 给 RPC 明确的未投递原因和无需模型的恢复入口；保留风险检查，不用自动重发代替确认。 |
| **高：改写新证据，但无法保证出站阻断** | 旧版 221–275、311–330；[Auto 295–351](https://github.com/xiaquwan1001/pi-plugins-src/blob/5716354e/pi-auto-unified/pi-auto/src/units/session/model-policy.ts#L295-L351)、[388–407](https://github.com/xiaquwan1001/pi-plugins-src/blob/5716354e/pi-auto-unified/pi-auto/src/units/session/model-policy.ts#L388-L407)。请求检查替换投影副本，尝试 `abort`，不删除不兼容媒体后代发。凭据类失败的 `errorMessage` 可在落盘前换成类别；工具结果的正文、`details`、`structuredContent` 都可被隔离，仍可能显示成功。这不是重写旧 JSONL，也不能回滚工具已产生的外部副作用。 | 实际出站拒绝在网关验证；对隔离结果标明哪些字段不再完整，验收不能只看成功标记。 |
| **高：已答完仍会继续** | 独立版 [0.3.0 的计数续轮](https://github.com/xiaquwan1001/pi-plugins-src/blob/06ed44f5/pi-astra-guard/extensions/pi-astra-guard.ts#L182-L201) 在 0.4.0 的 332–373 改成需待办证据，8.1.3 又恢复纯计数路径。[Auto 422–464](https://github.com/xiaquwan1001/pi-plugins-src/blob/5716354e/pi-auto-unified/pi-auto/src/units/session/model-policy.ts#L422-L464) 在 `passive` 判断**之前**就能给手动主会话追加 [返回 `continue: true` 的草稿](../pi-session-inject/src/inject.mjs#L17-L24)。有效助手不足 15 或工具不足 1 即可触发，不必有待办；只缺 user 不触发，默认至多 3 次，后续要求新增工具结果。它还[建议查看 peer、审计仓库](../pi-auto-unified/pi-auto/src/policy/model-text.ts#L22-L29)，会造成额外请求和范围偏移。 | 默认只显示计数，把主动续轮留给明确待办。当前 `maxAutoContinue: 0` 可停两类续轮，不会停首轮 steer。 |
| **中高：派发误杀或工具停工** | 旧版 277–310；[Auto 353–387](https://github.com/xiaquwan1001/pi-plugins-src/blob/5716354e/pi-auto-unified/pi-auto/src/units/session/model-policy.ts#L353-L387)。[投影](../pi-auto-unified/pi-auto/src/units/session/branch.ts#L60-L117) 收集拟调用和嵌套记录，按[小写与折叠空白后的任务文本](../pi-auto-unified/pi-auto-core/src/model-policy.mjs#L240-L256)去重，不看目标目录、预览、成功与否。不同目录的同文任务、失败后的重试都可被挡。显式任务停工、成功交接、非主会话或混批交接也有工具门。拒绝返回 `block` 和 `terminate`；Pi 1.12 仅在整批结果都要求终止时结束工具驱动的跟进，不是整批回滚。 | 去重依据改为已受理的任务身份，单独处理 dry-run、失败与授权重试。 |
| **中高：手动操作也被接管** | 旧版 198–219；[Auto 259–293](https://github.com/xiaquwan1001/pi-plugins-src/blob/5716354e/pi-auto-unified/pi-auto/src/units/session/model-policy.ts#L259-L293)。写入系统指引；受控模型切向非受控时尝试 `setModel` 切回。受控历史仍能触发取消压缩和分支预览，**不等于**仅靠历史就启动所有准入检查。模型别名还会按 payload 二次判断。 | 分开配置提醒和强制策略；`blockModelSwitch`、`blockCompaction` 是不同开关。风险分支另有保护。 |
| **中：扩展消息像真人** | 0.4.0 有系统段和 `custom_message`，没有这条首轮 user 提醒。[8.1.0 新增 steer](https://github.com/xiaquwan1001/pi-plugins-src/commit/77b2b3c9)；Auto 240–276、335–338 将 `steerOnUserInput` 排成 user 消息。默认历史 user 扣除已知注入再加本轮不足 2 时才排入，扩展发起的整轮输入也可能触发；来源标记在内存，重载不可靠。user 角色还会清掉部分任务/拒收状态，不能当作真人授权。 | 需要分辨来源时使用显式标记；`PI_ASTRA_GUARD_STEER_ON_USER=off` 仅关闭这条。`context_usage` 不注入。 |
| **中：接管结算但到线未必提醒** | [主入口](../pi-auto-unified/pi-auto/extensions/pi-auto.ts#L167-L187) 和[结算器](../pi-auto-unified/pi-auto/src/units/session/settle.ts#L132-L141) 不再叠加通用 loop、百分比交接、错误轻推。Auto 422–464 在交接判断前遇到子任务 waiting/failed、等待件、未知用量、硬线等会返回；不能依赖一定收到预警。可选的[子代理必载注册](../pi-auto-unified/pi-auto/src/units/session/children.ts#L5-L26)若失败，工具门在匹配模型之前就挡三种启动工具，非受控会话也受影响。 | 只读预警与申请续轮拆开。注册失败应明确作用域；注册、回执、受控请求命中分别验收。 |
| **中：本机敏感数据读取与误报** | 旧版 [guard.mjs 363–379](https://github.com/xiaquwan1001/pi-plugins-src/blob/deb676c7/pi-astra-guard/src/guard.mjs#L363-L379) 与 [Auto 的已知值加载器](../pi-auto-unified/pi-auto/src/units/session/known-values.ts) 默认可读取本机认证配置做内存精确匹配，读失败仍做模式判断。[结构检查](../pi-auto-unified/pi-auto-core/src/model-policy.mjs#L163-L235) 也查对象键，无法检查的循环/超深对象按风险处理。`pi-auto-core` 0.6.0 可能拦纯连字符占位符，0.6.1 改为低置信；仅看 Auto 版本无法判断实际规则。 | 核对实际解析的依赖版本；限制已知值来源，误报测试只用合成值。 |

## 复核证据

用临时导出的 `deb676c7` 和 `5716354e` 仅策略入口注册同一组模拟钩子，不读取真实凭据、不派单、不连接模型。下表是各场景独立输入的观察结果；`abort` 表示钩子调用，非网络证据。

| 场景 | 0.4.0 | Auto 8.1.5 源码 |
|---|---|---|
| 46 个顶层 + 55 个嵌套，依次检查 RPC / 普通工具 / context | handled / block / abort | 全放行 |
| 交接错误后追加 user，再调用普通工具 | block | 放行 |
| 手动短会话，无待办证据 | 无草稿 | continue |
| 注册失败后非受控模型派单；失败的 peer 预览后跨目录同文再派 | 均 block | 均 block |
| 受控历史切到其他模型后压缩；提供方内容拒绝后新 RPC；子任务在途时到预警线 | 取消；handled；无草稿 | 同左 |

回归入口：[准入与分支](../pi-auto-unified/pi-auto/test/model-policy.test.mjs)、[手动会话与等待](../pi-auto-unified/pi-auto/test/model-settle.test.mjs)、[风险分类](../pi-auto-unified/pi-auto/test/model-safety.test.mjs)、[真实 SDK 加载与重载](../pi-auto-unified/pi-auto/test/model-policy-sdk.test.mjs)。在仓根执行 `node --test pi-auto-unified/pi-auto/test/model-*.test.mjs`。恢复步骤和开关见[模型策略文档](../pi-auto-unified/pi-auto/docs/model-policy.md)。
