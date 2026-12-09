# LANE-M — 附件路径引用（attachments）实现报告

仓库：`/home/xuqianhui/pi-plugins/pi-mailbox`（未 commit / push / publish；`git status` 无 staged）

## 改了哪些文件

| 文件:行 | 改动 |
|---|---|
| `contract.md:78` | §2 字段表新增可选 `attachments`：`Array<{path,mimeType?,name?}>`，缺失/空 = 老行为 |
| `contract.md:115-126` | 读方语义新增第 8 条：路径白名单 / 失败只降级不整条 `.bad` / 不复制字节（三点） |
| `contract.md:142,169` | 写方清单 + 变更记录（2026-12-08，版本仍 1） |
| `src/delivery.ts:20-34` | 新增 `InboxAttachment` 类型；`InboxMessage.attachments?` |
| `src/delivery.ts:48,149-150` | `DeliveryPlan.merged` 带 `attachments`（逐条按序拼接，不丢） |
| `src/delivery.ts:176-177,275-296,323-329` | `send` 回调扩为 `(text, attachments, deliverAs)`；单发/合并都透传；`delivered.log` 记附件数 |
| `src/attachments.ts`（新，140 行） | 白名单校验 + 32MB 闸 + base64 组装；`buildUserContent()` / `MAX_ATTACHMENT_BYTES` / `uploadsDir()` / `guessImageMimeType()` |
| `index.ts:43,165` | `send` 实现：`pi.sendUserMessage(buildUserContent(text, attachments), { deliverAs })` |
| `index.ts:14-15,45` | 头注释与 `send` 注释；re-export `InboxAttachment` 类型 |
| `src/contract.mjs:118` | `writeMessage()` 透传 `attachments`（仅路径，不传二进制） |
| `src/contract.d.mts:38-39` | `OutboxMessage.attachments?` 声明 |
| `bin/mailbox-send:19,59,77,114-129,211,215,220` | `--attach`（可重复）+ `--attach-mime`（配合最后一个 attach）；用法/干跑/成功行同步 |
| `test/attachments.test.mjs`（新，237 行） | 7 条用例（见下） |

## `attachments` 三张表

**解析（读方 `drainInbox` → `src/attachments.ts`）**

| 输入 | 结果 |
|---|---|
| 无字段 / `[]` / 非数组 | 与改动前完全一致：`send` 收到纯字符串 |
| 有图片（`mimeType` 以 `image/` 开头，或扩展名命中 .png/.jpg/.jpeg/.gif/.webp/.bmp/.heic） | 读文件 → base64 → content 数组：`[{type:"text",text}, {type:"image",data,mimeType}, …]`，文本在前 |
| 非图片（如 `application/pdf`） | 不进数组；`[附件] <path>` 追加到正文尾（最后文本元素），content 仍是字符串 |
| `mimeType` 缺失 | 按扩展名猜；猜不出 ⇒ 按非图片处理（只给路径） |
| `pi-auto` 合并批 | 各条 `attachments` 按原序拼接，仍逐条走同一道校验 |

**校验（`resolveAttachment()`，顺序固定）**

| 判据 | 失败 reason |
|---|---|
| 非空字符串且 `path.isAbsolute` | `empty-path` / `not-absolute` |
| `fs.realpathSync(path)` 成功 | `not-found` |
| realpath 后落在 `mailboxRoot()` 或 `uploadsDir()` 子树（比 `root + sep` 前缀） | `outside-allowlist` |
| `statSync().isFile()` | `not-regular-file` |
| `size <= 32 * 1024 * 1024`（与 hub `MAX_ATTACHMENT_BYTES` 同口径） | `too-large` |
| mime 已知（声明或扩展名） | `unknown-mime` |
| 图片读取成功 | `read:<error>` |

**降级（失败不整条丢）**：该条 `path` 以 `[附件] <path>` 追加正文 + 记一行
`logs/error.log`（`where:"attachment"`, `reason`）；其余附件与正文照常投递，消息文件不会被改名 `.bad`。

## 测试命令与结果

- `npm test` → `tests 58 / pass 57 / fail 0 / skipped 1`（skip 是既有的「缺兄弟仓写方」诚实跳过）；
  新增 7 条全绿：①图片 → 数组含 `{type:"image"}` 且 base64/文本序正确；②缺 mimeType 猜 `.jpg`；
  ③非图片 → 字符串含 `[附件] path`；④白名单外 + `../` 穿越 + 符号链接 → 降级、不读、不抛、记 reason；
  ⑤32MB+1 → 降级 `too-large`；⑥无 attachments → `content === 文本` 且 `options === {deliverAs:"steer"}`；
  ⑦`mailbox-send --attach/--attach-mime` 落盘只有 `{path,name,mimeType}`。
- `npm run typecheck` → 退出 0（无输出）。
- `node bin/contract-check.mjs`（顺手回归）→ `SUMMARY pass=20 fail=0`。
- 第 7 项说明：`bin/contract-check.mjs` **不校验 inbox 消息字段集**（C2 只比 contractVersion + 子目录 +
  mailboxRoot；全文无 `deliverAs/expiresAt/attachments` 字段白名单），因此无需改动，未知字段告警不存在。

## 已知限制

- pi 没有通用文件附件输入：非图片附件只能给 `[附件] <path>`，owner 仍需自己 `read`。
- 图片走 `ImageContent`：base64 后常驻内存（32MB 上限 ⇒ 单条最多约 43MB 字符串），且只支持
  pi 支持的图片 mime（PNG/JPEG/GIF/WebP；HEIC 是否被模型接受取决于 provider）。
- 32MB 是**单附件**闸；一批多个附件没有总量闸（按消息条数自然受限）。
- `.heic` 只在声明/猜出 mime 后按图片读，不做格式转码。
- `attachments` 里 `name` 仅作元数据（日志/人工排查），不参与注入内容。
- `pi.sendUserMessage(content, {deliverAs})` 的 content 数组已按安装的 SDK 类型
  （`pi-coding-agent/dist/core/extensions/types.d.ts:359`）验证；本仓 `peerDependencies >=1.0.0`，
  更旧 SDK 若只收字符串，`buildUserContent` 无附件时仍返回字符串，但图片能力需在运行态确认
  （本次未跨版本实测，标 `未验证:旧 SDK`；纯字符串降级路径不受影响）。
