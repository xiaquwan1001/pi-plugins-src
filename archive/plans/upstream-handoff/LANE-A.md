# LANE-A：pi-wechat-assistant-plus → 上游能力提案调研

调研时间锚点：上游最新 PR `createdAt` = 2026-12-04（`gh pr list` 实测），npm latest 1.0.2 (2026-12-04)。
本地材料：`/tmp/wap/package/`（v0.1.2，依赖 `pi-wechat-assistant: ^1.0.1`，见 package.json:53）。
上游源码引用均取自 `gh api .../contents/<path>` 拉取的 **main 分支当前内容**（≈1.0.2）。

## 上游画像

1. **仓库规模与活跃度**：27 stars / 13 forks / MIT / `pushedAt 2026-12-04T14:04:20Z` / `createdAt 2026-05-30`。
   证据：`gh repo view shenjiecode/pi-wechat-assistant --json stargazerCount,forkCount,pushedAt,licenseInfo`。高置信。
2. **有贡献指南，且明确要求"大改动先开 issue"**：`.github/CONTRIBUTING.md` 存在（3 段，指向 `docs/CONTRIBUTING.md`），正文原文
   "较大的行为变化请先在 issue 中讨论"（`.github/CONTRIBUTING.md`）与 "较大的行为变化请先在 issue 中描述问题与预期行为，再开始实现"（`docs/CONTRIBUTING.md` 第 3 行）。
   流程硬约束：分支 `feat/*,fix/* → PR → develop → PR → main`；PR 前必须 `npm run check` + `npm run typecheck:pi`；"必需批准数为 0，由维护者人工审查合并"。高置信。
3. **有模板**：`.github/ISSUE_TEMPLATE/{bug_report.md,feature_request.md,config.yml}`、`.github/pull_request_template.md`（含 `npm run check` / `npm run test:e2e` / `npm run typecheck:pi` 三复选框，中英双语，原文 "Use any language you are comfortable with. No translation is required"）。高置信。
4. **外部 PR 占比（近 30 天，窗口 2026-11-04→12-04）**：新建 PR 16 个，其中外部作者 **1** 个（#64 `neo-w2z`，已 MERGED）；其余为 `shenjiecode` 本人发布/chore 与 dependabot。
   证据：`gh pr list --state all --limit 60 --json number,author,mergedAt,state,createdAt` + 脚本统计。外部 PR 合并率 1/1（样本过小，见"缺失证据"）。
   近 90 天（since 2026-09-05）：外部 PR 8 个，合并 4（#64/#49/#34/#15），关闭未合并 4（#14/#13/#10/#9）→ 外部合并率 50%。高置信（数字直接来自 JSON）。
5. **回应节奏与语言**：维护者用**中英双语成对回复**并写清"哪个版本发布/如何升级"。实测片段：
   - #61（2026-11-30T18:50 开）→ 维护者 2026-12-01T07:25 回复并关闭（≈12.5h），回复正文给出 `process-identity.ts` 级实现细节。
   - #53（2026-11-17 开）→ 2026-11-19 回复（v0.6.7）、2026-11-28 追加（v1.0.0 落实功能建议）。
   - 已有先例：维护者对**本地补丁类建议**回"感谢详细建议，本地补丁可以撤掉了"（#17，"已在 v0.5.2 发布…本地补丁可以撤掉了"）——这正是本提案的目标形态。高置信。
6. **相似需求检索**：逐个关键词 `gh search issues --repo shenjiecode/pi-wechat-assistant`：
   分片 / 拆分 / 800 / 长轮询 / 会话失效 / 节流 / 5xx / 健康 / 未知命令 / errcode → **均返回 `[]`**；轮询→仅 #4（历史消息重复，无关）；僵死→仅 #61（PID 复用，无关）；别名→仅 #61；重试→#61/#53/#33/#31/#7/#11/#4（均非"发送 5xx 重试"）。
   结论：**8 个关键词对应需求在上游均无既有 issue**（`-14` 查询因 gh 参数解析失败 `unknown shorthand flag: '1' in -14`，改用"会话过期"检索，未命中 -14 主题）。高置信。
7. **当前 open issue 数 = 0**：`gh issue list --state open -R ...` 返回 `[]`，`gh api repos/.../issues?state=open | length` = `0`。即你这条 issue 会是近期唯一的新 issue，曝光成本低、也无需排队。高置信。

## 分项判定

> 说明：README 的"它加了什么"表实际是 **9 行**（非 7 项），下表逐行判定。上游行号取自 main 分支文件。

| # | 能力 | 判定 | 理由 | 证据 |
|---|---|---|---|---|
| 1 | 文本分片上限 800→4000 | **适合并入上游通用行为**（建议做成 config，默认值另议） | 上游硬编码 `800` 且**无任何配置键**（`resolveConfig` 里没有 chunk 字段），是纯缺失能力；官方渠道口径 4000 已有共识 | 上游 `src/messaging/message.ts:2` `const DEFAULT_CHUNK_SIZE = 800`；`src/bridge/config-values.ts` `resolveConfig()` 无 chunk 字段；本层 `src/patches/chunk.ts:18-19` 只替换默认参数 |
| 2 | 发送 5xx 重试 3 次 | **适合并入上游通用行为** | 上游只有 `ret=-2` 去 token 重试一次，对 HTTP 5xx 无补偿；本层已做"仅 5xx 且排除 -2/-14"的保守判定，语义清晰 | 上游 `src/wechat/client.ts:226` 仅 `error.code !== -2` 分支；本层 `src/patches/send.ts:23-27` `isRetryableSendError`（`status>=500`，排除 `-2/-14`）→ 明确只重试"确定未送达" |
| 3 | 发送节流 1000ms | **需要上游先定语义**（是否收、默认开/关、按发起时刻还是完成时刻） | 1000ms 是本地经验值，不是协议要求；上游 `trackSend` 无任何间隔控制，且有 outbox 补发，节流策略与 outbox 的相互作用需维护者拍板 | 上游 `src/wechat/client.ts:274` `trackSend` 直接执行，无 delay；本层 `src/patches/send.ts:50-66`（按"发起时刻"排程 + `pendingThrottle` 与 `pauseSending` 协同，见 `:91-99`） |
| 4 | 长轮询僵死看门狗（70s abort + 1/2/4s 退避） | **不建议提**（至少不该以"上游缺兜底"为理由） | 上游 `getUpdates` 请求本身带 40s 超时，且 `runPoll` 对非 abort 错误**已有** 1s→10s 指数退避重试；`TimeoutError` 不满足 `isAbortError`，因此 40s 超时后本来就会重试。70s 看门狗在 40s 超时存在的前提下几乎不会触发 | 上游 `src/wechat/api.ts:132` `apiPost(..., 40_000, signal)`；`src/extension/runtime.ts:485-505`（`:498` -14 分支、`:502-503` `delay(retryDelay)` + `retryDelay = min(×2, POLL_RETRY_MAX_MS)`）；`src/shared/constants.ts:5-6` `POLL_RETRY_BASE_MS=1_000 / MAX=10_000`；`src/shared/utils.ts:45-47` `isAbortError` 仅匹配 `name === 'AbortError'`。**与 README "上游缺兜底" 表述冲突，见下节** |
| 5 | `-14` 会话失效自愈 30/60/120s | **需要上游先定语义** | 上游现在是"提示后 `break`"的**有意设计**（让用户 `/wechat login --force`）；重试是否能真恢复取决于 token 生命周期，属产品/安全判断，不该由外部 PR 单方面改默认行为 | 上游 `src/extension/runtime.ts:498-500` `if (error instanceof SessionExpiredError) { this.notify('微信凭证失效，请手动执行 /wechat login --force 重新登录','error'); break }`；本层 `src/patches/poll.ts:123-130` + `src/settings.ts:23` `SESSION_EXPIRED_RETRY_MS = [30_000,60_000,120_000]` |
| 6 | 上线提示（启动推一条含 /help 的微信消息） | **属个人本地偏好** | 上游 `notifyStart` 只调生命周期 API，不发消息；发一条欢迎语是打扰性选择，且与 `sendAck` 类噪声控制取向相反 | 上游 `src/wechat/client.ts:202-203` `notifyStart(){ await this.notifyLifecycle('start') }`；本层 `src/patches/remote.ts:57-65` 额外 `sendText(this.userId, STARTUP_HINT_TEXT)`（可关） |
| 7 | 中文别名（`/状态`、`/新建`；裸词只认中文） | **需要上游先定 API/词表** | 上游 12 个命令名是英文且集中在一张 `commands` 表；中文别名要定"哪些词、裸词是否放行、破坏性命令（/new /stop）是否允许裸发"，属产品口径；本层已给出"裸词只认 CJK"的保守方案 | 上游 `src/extension/remote-commands.ts:277` `if (!trimmed.startsWith('/')) return false`；本层 `src/aliases.ts:11-23`（`REMOTE_ALIASES` 全表）与 `:27-30` `BARE_ALIASES`（只保留 CJK），`src/patches/poll.ts:77-83` |
| 8 | 未知斜杠命令回提示 | **适合并入（小 PR）**，但需上游确认放行规则 | 上游对未知 `/cmd` 直接 `return false` → 静默当作 prompt 发给模型；本层增加了"像命令才拦截（1-20 位字母/汉字）、路径/URL 放行"的规则，改动小、无配置面 | 上游 `src/extension/remote-commands.ts:281` `if (!handler) return false`；本层 `src/patches/remote.ts:34-39`（`/^[A-Za-z\u4e00-\u9fa5]{1,20}$/` 才回"未知命令"） |
| 9 | 连接健康台账（轮询成功时间/僵死次数/-14 次数/最近错误） | **需要上游先定 API/呈现** | 上游已有 `/wechat status`、`lastLifecycle`、`debugLog` 与状态回调；再加一组计数属"信息怎么呈现"的设计选择，宜由维护者定字段与展示位置 | 上游 `src/extension/status.ts`、`src/wechat/client.ts:206-216` `lastLifecycle`；本层 `src/state.ts` + `src/patches/poll.ts:118-119,124,133,136` 写入 health |

**一句总结**：可"直接小 PR"的只有 #1、#2、#8；#3/#5/#7/#9 需要维护者先定语义（适合一条 issue 里讨论）；#4 证据不支持、#6 是本地口味（建议明确说"不必收"，用来换取信任）。

## issue 正文

标题 + 正文合计 **490 字符**（不含换行，脚本统计；≤500）。语气为"先问意愿、不直接开 PR"，并主动列出自己判断"不必收"的项，降低维护者评审成本。

```text
标题：可并入的若干行为差异（补丁层实测），愿意按你的口味拆 PR

我用一个依赖上游、不 fork 的补丁层（npm: pi-wechat-assistant-plus）实测了这些点，想先问你想收哪些，再按 develop 拆小 PR：
1. 分片 800→可配 4000（message.ts:2 硬编码，无开关）
2. 发送 5xx 重试（现仅 ret=-2 不带 token 重试一次）
3. 相邻发送 1000ms 节流
4. -14 按 30/60/120s 自愈，用尽才停桥（runtime.ts:498 现直接 break）
5. 未知斜杠命令回提示（remote-commands.ts:281 现静默转模型）
6. 中文别名「状态/新建」，裸词只认中文以免误触 /new /stop
7. 上线提示、连接健康——我判断是本地口味，不必收
另：看门狗我没复现出「promise 不 settle」，上游 40s 超时+1s→10s 退避（runtime.ts:502）似已够用，可略。
每项都能做成 config 开关或改默认值。你点头的我就带回归测试提 PR，拿不准的先在这里定语义。
```

**建议拆分顺序**
1. **第一批（一个 PR 拿下，可直接开）**：#1 分片上限做成 config（保留 800 默认，新增 `textChunkLimit` 走 `resolveConfig()` + `PI_WECHAT_TEXT_CHUNK_LIMIT` 的既有 env 约定）+ #2 发送 5xx 重试（默认 0 次或 3 次由维护者定）。两项都是"补缺失"、无交互设计、易写回归测试。
2. **第二批（小 PR）**：#8 未知命令提示（需先确认是否拦截 `/path` `/url`）。
3. **第三批（只做 issue 讨论，别开 PR）**：#3 节流、#5 `-14` 自愈、#7 中文别名词表、#9 健康台账字段——都涉及默认行为或产品口径。
4. **不提**：#4 看门狗（除非能给出真实 `promise 不 settle` 复现日志）、#6 上线提示。
5. 若维护者只想要 1–2 项：优先 #1（价值最高、风险最低）。

## 结论

**recommendation：先发 issue（单条 feature request，用 `feature_request.md` 的"使用场景 / 预期行为"两段式），不要直接开 PR。**

理由（均有上文证据）：(a) 上游贡献指南两处明确要求"较大的行为变化先 issue 后实现"，且本提案一次涉及 9 项，属"大改动"；(b) 外部 PR 近 30 天只有 1 个、近 90 天外部合并率 50%，贸然开 PR 被拒成本高；(c) 当前 open issue = 0，你的 issue 一定被看到；(d) 维护者历史上对"本地补丁转正"是接受态度（#17 "本地补丁可以撤掉了"）。

**5 分钟内可执行（只写不跑；`gh` 已登录 xiaquwan1001）**

```bash
# 0) 落盘正文：把上面 text 块去掉首行"标题：…"后写入 /tmp/issue-body.md
# 1) 预检：确认仓库/登录/该仓库是否支持 issue（只读）
gh auth status | head -5
gh issue list -R shenjiecode/pi-wechat-assistant --state open --limit 3
# 2) 提交（对外写操作，本 lane 未执行；不加 --label，避免仓库无该 label 而失败）
gh issue create -R shenjiecode/pi-wechat-assistant \
  --title "可并入的若干行为差异（补丁层实测），愿意按你的口味拆 PR" \
  --body-file /tmp/issue-body.md
```

> 注意：`gh issue create` 是**对外写操作**，本 lane 未执行，仅写在报告里。

## 矛盾与未验证

- **README "上游缺兜底" 与源码冲突**：README 称长轮询"上游自带 40s 超时，但缺兜底"；实测 `runtime.ts:502-503` 已有 1s→10s 指数退避重试，且 40s `AbortSignal.timeout` 使请求必然 settle。故 70s 看门狗在正常情况下不会触发，其"防止游标被推进"的收益未被验证。
- **样本过小**：近 30 天外部 PR 仅 1 个，"外部合并率 100%"无统计意义；近 90 天 8 个（合并 4）更可参考。
- **未验证**：`-14` 自愈是否真能让会话恢复（无真机日志）；4000 字符是否被微信侧实际接受（README 称"与微信官方渠道插件同口径"，未在上游文档中找到依据）；上游 1.0.2 是否仍导出本层依赖的全部符号（本 lane 只核对了 4 个文件路径存在，未跑装载验证）。
- **能力条数**：任务描述为"7 项"，README 表格实为 9 行，已按 9 项逐行判定。
