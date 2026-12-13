# PUBLISH — pi-session-integrity@0.6.0（发布那一页，不执行）

实测时间 2026-12-13 14:2x（+0800）。registry 现状：`dist-tags.latest = 0.5.7`（`curl registry.npmjs.org/pi-session-integrity`）。

## 1. 发布前置闸（三条全绿，读数照抄）

| 闸 | 命令 | 读数 |
|---|---|---|
| 包自检 | `cd pi-session-integrity && npm run validate` | 14:16 读数 `tests 59 / pass 59 / fail 0`、`import ok`、tsc clean —— **但 14:2x 复跑已变红，见 §5，闸不可信** |
| 发布面（用例对账） | `bash scripts/check-release-face.sh --tests` | `SUMMARY pass=14 fail=0 skip=0 mode=tests` |
| 发布面（离线 npm 段） | `bash scripts/check-release-face.sh --offline` | `SUMMARY pass=18 fail=0 skip=0 mode=offline` |
| 包内容 | `npm pack --dry-run` | `total files: 16`、package 55.5 kB、unpacked 156.6 kB、shasum 3db1c1f1… |

包内容核查：16 文件全在 `files` 白名单内（core.mjs / src / extensions / bin / README / CHANGELOG / LICENSE）；
**无 `.pi/plans`**（`has_plans false`）、包内对 `/home/xuqianhui`、`.pi/plans`、`private-patterns` 的 grep 命中数 **全 0**（scan_done 无输出行）。

## 2. 凭据：结论与旧前提相反 —— **不需要人解锁 keyring**

实测四条（不打印任何 secret 值）：

1. `ls -l ~/.npmrc` → `-rw------- 74B Dec 6 15:25`；`grep -c _authToken` → **1**；该行是模板 `//registry.npmjs.org/:_authToken=${NPM_TOKEN}`（`npmrc_has_template=YES`，等号右侧长度 12 = `${NPM_TOKEN}`）。**不是字面 token**。
2. `command -v npm-kr` → **rc=1（不在 PATH）**，但文件**存在**：`/home/xuqianhui/.local/bin/npm-kr`（1780B, `-rwxr-xr-x`, Dec 6 15:24）。`command -v npm-pub` → rc=1，文件存在 `~/bin/npm-pub`。
3. keyring：`secret-tool lookup service npm account xuqianhui` → **`keyring_rc=0`（条目在且可取）**。
4. `~/bin/npmrc-guard --status` 尾行：`2026-12-06T15:25:40 fix literal_token verdict=dead adopted=no quarantined=yes file=/home/xuqianhui/.npmrc`（自愈已完成，当前只剩模板行）。

**根因**：本 agent shell 的 PATH 是 `~/.local/share/pi-node/current/bin:~/.pi/agent/bin:/usr/local/sbin:…`，**不含 `~/.local/bin` 与 `~/bin`**（二者在 `~/.shellpath` 第 24/25 行，非登录 shell 不源它）。于是
- `~/bin/npm-pub` 第 8 行 `exec npm-kr` 找不到 → 「npm-kr 缺失」是 **PATH 现象**；
- `npm whoami` 直接跑 → `.npmrc` 的 `${NPM_TOKEN}` 在本 shell 未展开/为空 → **E401**（不是 token 失效）。

**验证（已做，未发布）**：`PATH="$HOME/.local/bin:$PATH" ~/bin/npm-pub whoami` → `xuqianhui`, rc=0（裸跑 `npm whoami`=E401）。复核探针：`secret-tool lookup service npm account xuqianhui >/dev/null; echo keyring_rc=$?`（期望 0）。
只有在 `npm-pub whoami` **也** 401 时，才需要人做：`secret-tool store --label='npm token (xuqianhui)' service npm account xuqianhui`。

## 3. 发布序列（照抄即可）

```bash
cd /home/xuqianhui/pi-plugins/pi-session-integrity
PATH="$HOME/.local/bin:$PATH" timeout -k 30 300 ~/bin/npm-pub publish --access public
PATH="$HOME/.local/bin:$PATH" ~/bin/npm-pub view pi-session-integrity version   # 断言 = 0.6.0
git -C /home/xuqianhui/pi-plugins tag -a 'pi-session-integrity@0.6.0' -m 'pi-session-integrity 0.6.0'
```
断言用 registry 而不是命令回显：`curl -s https://registry.npmjs.org/pi-session-integrity | jq -r '."dist-tags".latest'` → `0.6.0`。
CHANGELOG 已就位：`CHANGELOG.md` 首条即 `## 0.6.0 — 2026-12-13`（无需再写）。

**可能的中途分支（规则 §2FA & staged 口径，npm 11.19.1 ≥ 11.15）**：回显 `Your package is being processed…` 或
`E409 Cannot publish over previously staged version` **不是失败** → `npm stage list` 看 stage-id → `npm stage approve <id>`
（此步要 2FA，**这才是真正的人做点**）；等 3–5 min 用 curl 复核，别连发。

**回滚（规则口径：先 unpublish，不能才 deprecate）**：`npm-pub view pi-session-integrity@0.6.0 time`（<72h？）→
`npm-pub view pi-session-integrity@0.6.0 dependencies`（别处是否依赖）→ `npm-pub unpublish pi-session-integrity@0.6.0`；
超 72h / 被依赖 / 权限不足才 `npm-pub deprecate pi-session-integrity@0.6.0 "retired <日期>: use <后继>"`，并同改 README。
两种做法都**当场复核**（`view <pkg> version` 404 / `curl -o /dev/null -w '%{http_code}'`），不看命令回显。

## 4. 发布后必做两件

1. **给 hub 发 mailbox 确认**：`cd /home/xuqianhui/pi-plugins && node pi-mailbox/bin/mailbox-send -C /home/xuqianhui/pi-hub-suite "<正文>"`
   正文须含：`pi-session-integrity@0.6.0` 已发 + `npm view` 读数（`latest=0.6.0`）+ 引用本批 `NEGOTIATION.md` 契约
   （指针两态、`mode` 缺省按 `owner`、活 owner 仍 409、`claimed:true`、`CORE_API_VERSION` 仍 3），并请对方把 `^0.5.6` 收到精确 `0.6.0`。
2. **改 REPORT.md §4 第 4 条**：「`0.6.0` **未发布**」→「`0.6.0` 已发布（YYYY-MM-DD，`npm view` 读数 0.6.0）」，并把 §5「是否发布」勾掉。

## 5. 诚实登记（当前真实状态，不含任何「修复已生效」的猜测）

- 本 shell `npm whoami` = **E401**；原因是 `${NPM_TOKEN}` 未注入，**不是** keyring 丢了 token（keyring_rc=0 且 `npm-pub whoami` 通）。
- `~/bin/npm-pub` 在**裸 PATH** 下必挂（第 8 行 `exec npm-kr` → command not found）。**修法未落地到持久层**：`~/.shellpath` 已含两目录，但非登录 shell 不源它；本次只在命令行前缀补 PATH，**没有改任何 rc 文件**。
- **工作区在我跑闸期间被改红了（最硬的卡点）**：`docs/ownership.md`+`src/owner.mjs`（+200/−60，指针 `owners/<key>.lock/` 临界区，正是 REPORT §4 第 1 条的 CAS 修复）与新增 `test/takeover-concurrent.test.mjs` 的 mtime 均为 14:17–14:18，非本任务所写。现在复跑：`tests 62 / pass 61 / fail 1`，红的是「真双进程同时首写 20 轮：每轮恰好一家 owner，输家 refreshOwner 失败」。⇒ **不能在当前工作树发布**：要么等该批落地并把闸重跑到全绿，要么从干净 HEAD（154020e）重跑 §1 三条闸再发。
- 因为闸是移动靶，**publish 前必须重跑三闸并记读数**；registry.tsv 写的是「用例 59」，现在 62，发布前要对齐。
- `registry.tsv` 第 62 列已写 `npm:...@0.6.0`，实际 latest=0.5.7 —— 发布前是超前的，发布后自证成真；离线闸不联网所以不红。
- 人做点只有两个候选：①树上那批改动需人（或其 agent）落地并转绿；②若 publish 落到 **staged + 2FA**，`npm stage approve` 必须人跑。**凭据本身不需要人**。

未执行：publish / git add / commit / push / tag（本页只写这一份新文件）。
