# mailbox-attach-refs — pi-mailbox 附件引用字段（复用 pi 原生 content 数组）

日期 2026-12-08 · L0 父会话 · 上游依赖：pi-hub v0.17.6 已发（attach 模式把图落到 `UPLOAD_DIR` 并在正文写 `[附件] <abs>`）

## 决策（用户口径）

- 消息带**引用字段**，不带二进制；不落盘、不复制字节。
- 投递时**复用 pi 原生** `pi.sendUserMessage(content: string | (TextContent | ImageContent)[])`（`dist/core/extensions/types.d.ts:359`），
  图片读文件转 `ImageContent`（`{type:"image", data(base64), mimeType}`），非图片保持正文路径引用。

## 契约增量（向后兼容，contractVersion 仍为 1）

`inbox/<pid>/*.json` 新增可选字段：

| 字段 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `attachments` | 可选 | `Array<{ path: string, mimeType?: string, name?: string }>` | 绝对路径引用；`path` 必须落在允许根内，否则该条降级为正文引用 |

- 缺字段 = 老行为（纯文本投递），读方零改动语义。
- 解析失败的 `attachments` 条目丢弃并记 `logs/error.log`，**不**让整条消息 `.bad`。

## Lane

| lane | 边界（唯一写者） | 产物 | gate |
|---|---|---|---|
| M | `/home/xuqianhui/pi-plugins/pi-mailbox/**` | 契约 + 投递 + CLI + 测试 | gate.sh |

## 硬约束

1. 附件路径白名单：`PI_MAILBOX_DIR`/mailbox 根、`UPLOAD_DIR`（`$PI_HUB_UPLOAD_DIR \|\| ~/.cache/pi-hub/uploads`）、以及消息正文声明的根。**不在白名单一律不读**（防任意文件读取）。
2. 单附件 ≤32MB（与 hub `MAX_ATTACHMENT_BYTES` 同口径），超限降级为正文路径。
3. 只认图片类 mimeType 走 `ImageContent`；其他类型一律正文路径引用（pi 没有通用文件附件输入）。
4. 不 `npm publish`、不 `git push`；只改工作区。
5. `npm test`（`node --test 'test/*.test.mjs'`）+ `npm run typecheck` 必须过。

## 验收

`bash .pi/plans/mailbox-attach-refs/gate.sh`
