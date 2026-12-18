# LANE-H：attach 模式收手机图片/文件（只传地址，不传二进制）
仓库 `/home/xuqianhui/pi-hub-suite/pi-hub`（v0.17.5，**未 commit / 未 push / 未 publish**），2026-12-08。

## 1. 改了哪些文件
| 文件:行 | 改动 |
|---|---|
| `src/attached-session.mjs:20-23,47-82` | import `path`/`randomBytes`/`UPLOAD_DIR` + `MIME_EXT` 表 + `writeAttachment()`：base64 解码 → `UPLOAD_DIR/<ts36>-<rand6>-attachment<ext>`（目录 0700、文件 0600、字节原样），不可用返回 `null` |
| `src/attached-session.mjs:322-357` | `#forward()` 重写：删掉图片 409 拦截 → 逐张落盘 → 正文拼 `[附件] <绝对路径>` → 返回体加 `attachments`/`skipped` |
| `src/attached-session.mjs:17-18` | 头部注释加第 5 条边界「图片/文件只传地址」 |
| `test/owner-attach.mjs:26-30,459-536` | 隔离加 `PI_HUB_UPLOAD_DIR=$TMP/uploads` 且**不预建**目录（0700 必须由被测代码建）；原「带图 ⇒ 409」改成 4 条正向用例（§4） |
| `README.md:816,827-833` | `/prompt` 行补 images；边界「图片不转发」→「图片/文件只传地址」（目录/权限/命名/降级/清理） |
| `CHANGELOG.md:211-222` | 「未发布」段 3 条 bullet（不动 `version`） |
| `.pi/plans/hub-gaps/gate.sh:35` | `session` lane 白名单加 `src/attached-session.mjs`（否则 A3 越界必红） |

server 零改动：`src/server.mjs:1687-1693 / 1723-1728` 早把 `images` 放进 `payload.images`，202 响应体形状不变。

## 2. 关键 diff 摘要
```
-  if (payload.images?.length) throw HttpError(409, "attach 模式只转发文本…", "attached_read_only")
-  if (!text.trim()) throw 400 empty_message
+  for (const image of payload.images ?? []) { try { writeAttachment(image) } catch { log } }   // 失败 → skipped++
+  if (!text.trim() && !attachments.length) throw 400 empty_message
+  const body = text.trim() ? (refs ? `${text}\n\n${refs}` : text) : refs;   // refs = 每张一行 `[附件] <abs>`
   const file = sendMailboxMessage({ pid: owner.pid, text: body, from: "pi-hub", deliverAs });
-  return { mode, owner, forwarded, deliverAs, file, command }
+  return { …, command, attachments: [abs…], skipped }
```
命名/权限/目录与 `POST /v1/upload`（`src/server.mjs:1942-1949`）逐条一致，`/v1/files?root=uploads` 直接列得到；
回收复用 `src/prune-files.mjs`（`PI_HUB_UPLOAD_TTL_MS / _MAX_FILES / _MAX_BYTES`），attach 不额外删。
`[附件] <path>` 与网页端 `web/app.js:1648` 给 `/v1/upload` 文档附件的前缀**同字符串**，渲染端不用分支。
`deliverAs`（prompt/steer→`steer`、follow_up→`followUp`）、TTL、原子写、日志全沿用 `sendMailboxMessage`。

## 3. 降级行为
| 情况 | 行为 |
|---|---|
| 缺 `data`/缺 `mimeType`/`data:""`/解码 0 字节 | 该条 `skipped++`，其余照常，不 500 |
| 写盘抛错（EACCES/ENOSPC…） | `try/catch` → `skipped++` + 一行 log，文本仍投递 |
| mimeType 不认识 | 照样落盘，扩展名 `.bin` |
| 有文本、部分图失败 | 投「文本 + 成功引用行」，返回体 `skipped>0` |
| 无文本只有图 | 正文即引用行（server 先塞默认文案「请看这些图片。」，端到端看到文案+引用） |
| 无文本且全失败 | `400 empty_message`（不放空信进信箱；断言信箱 0 文件） |

## 4. 测试命令与输出
```
$ node test/owner-attach.mjs            # 相关单测：零依赖、不 spawn pi、全临时目录
PASS prompt 带 1 张图 → UPLOAD_DIR 落盘（0600/.png）+ 正文含 `[附件] <绝对路径>`
PASS 图片条目缺字段/坏数据 → 降级 skipped（不 500、不丢文本）
PASS 无文本只有图 → 正文就是附件引用行
PASS 无文本且图片全不可用 → 400 empty_message（不放空信进信箱）
PASS 坏样本自证：把「活 owner 判活」改成恒 false ⇒ attach 断言必须红
OWNER-ATTACH: OK (36 passed)            # 改前 32；原 409 用例被 4 条替换

$ node test/check-syntax.mjs            # 仓库 check 脚本
check-syntax: 84/84 files ok            # exit=0

$ node test/changelog.mjs               # CHANGELOG 门槛（本批写了条目）
CHANGELOG: OK                           # exit=0

$ bash .pi/plans/hub-gaps/gate.sh --lane session
[gate] PASS A3 无白名单外改动
[gate] PASS S[session] test/events-passthrough.mjs (54 pass) / test/lock-per-turn.mjs (13 passed)
[gate] RESULT: PASS                     # exit=0
```
用例覆盖：①落盘目录 0700/文件 0600/命名正则/字节相等 + 信箱 `看图\n\n[附件] <abs>` + 返回体字段；
②5 条里 4 条坏 → `skipped=4`、无半成品文件、文本照发、未知 mime → `.bin`；③`follow_up` 只有图 →
正文即引用行且 `deliverAs=followUp`；④全坏且无文本 → 400 且信箱无文件。

## 5. 已知限制 / 交接
1. **地址而非多模态**：主人 pi 拿到 `[附件] /…png` 文本，要自己 `read`（依赖其 read 工具/图片支持）。
   与非 attach 路径差异：LiveSession 走 `pi --mode rpc` 的 `images` 原生多模态块，模型直接「看见」。
2. **≤4 张仍由 server 截断**（`slice(0,4)`），超出静默丢在路由层（本轮未改）。
3. **体积**：`/prompt` body 上限 `MAX_BODY=16 MiB`（base64 膨胀 ⇒ 单图≈11 MiB 实际可用），`/v1/upload` 32 MiB；
   attach 无额外单图上限，靠路由 413 兜。
4. **`attachments`/`skipped` 客户端看不到**：server 202 体未透出（有意不改对外契约）；本批**无真机端到端取证**。
5. **attach vs LiveSession 未在真 pi 上对跑**（需真进程 + owner 指针），属 verifier lane。
6. 顺带修门禁盲区：`hub-gaps --lane session` 白名单原不含 `src/attached-session.mjs`，改它 A3 就误报越界。
7. **唯一投递路径确认**：attach 的 `prompt`/`follow-up`/`steer`（`src/server.mjs:1697/1729/1748`）全部
   `AttachedSession.command` → `#forward` → `sendMailboxMessage`，没有第二处直投；本轮未扩改。
