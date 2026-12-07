# EVIDENCE —— 多写者/只读跟随立论的原始读数（2026-12-07）

全部可重跑；命令都在本目录或本机现成路径上。**不要改写正文数字**，重跑后逐条替换并写日期。

## E1 两个 SessionManager 同时追加同一份 .jsonl（不覆盖，但分叉）

```
$ node .pi/plans/session-owner-follower-20261207/evidence/probe-multiwriter.mjs
seed file: …/pi-mw-XXXX/s.jsonl

== 文件里实际行序（谁先落盘谁在前）==
session 01a250 parent=
message 181ddc parent=  seed
message 42d9fc parent=  181ddc A1
message e14372 parent=  181ddc B1
message dc11f7 parent=  42d9fc A2
message 9404ef parent=  e14372 B2

== 重新 resume 后看到的 ==
leaf: 9404ef
当前分支: seed -> B1 -> B2
entries 总数: 5 / 文件行数: 6
父节点缺失的孤儿行: 无

== D 做了一次 _rewriteFile 之后 ==
剩余行: 7 内容: session | seed | A1 | B1 | A2 | B2 | D1
C1 还在吗: false
```

判读：
- 正常追加**不撕裂、不覆盖**，但 A1→A2 成了旁支；`_buildIndex` 把**文件最后一行**当 leaf
  （`core/session-manager.ts:1123` `this.leafId = entry.id`）。
- `_rewriteFile()`（`session-manager.ts:1136`，`openSync(file,"w")`）会真覆盖：C1 丢。

## E2 光 attach 就写元数据（不喂输入）

```
$ node .pi/plans/session-owner-follower-20261207/evidence/attach-writes.mjs
before: 331 bytes / 2 lines
after : 463 bytes / 3 lines
last  : {"type":"thinking_level_change","id":"2771ee43","parentId":"4b3c6209",…,"thinkingLevel":"low"}
结论：attach 写入了（thinking_level_change）
```

机制：`packages/coding-agent/src/main.ts:938` 启动时 `setThinkingLevel(created.session.thinkingLevel)`；
`agent-session.ts` 里 `isChanging` 为真就 `appendThinkingLevelChange`
（`session-manager.ts:880`）。本机实测：第二次 attach 不重复写（会话已有同档记录），
但换 `--model` / 换 thinking 档位会写 `model_change` / `thinking_level_change`。

## E3 上游对会话文件没有任何锁

```
$ cd ~/work/pi-upstream/packages/coding-agent/src && rg -n "flock|proper-lockfile|lockfile|O_EXCL" --glob '*.ts'
core/trust-manager.ts / core/auth-storage.ts / core/settings-manager.ts / extensions/mcp/oauth.ts / package-manager-cli.ts
（session-manager.ts 零命中）
```

`appendFileSync` 出现在 `session-manager.ts:1199`（`_persist`）与 `:673`（尾半行补 `\n`）。

## E4 全库并发指纹（只读扫，无正文外泄）

```
$ timeout 300 python3 .pi/plans/session-owner-follower-20261207/evidence/forkscan.py
会话文件 3191；有分支点 172；兄弟分支10s内出现 48；父节点缺失 2
```

判读：48/3191 ≈ 1.5% 带「同父兄弟分支 10 s 内落盘」的并发双写指纹（也可能含 /tree 快速改道；
要更硬的归因得加 writer 标记，见 PLAN §6）。`_rewriteFile` 之外的覆盖不会留下孤儿，所以这数是下界。

## E5 hub 的锁协议已成孤儿（手机方向无互斥）

```
$ cd ~/pi-hub-suite/pi-hub && node bin/pi-hub.mjs doctor | head -6
session lock: fallback
  version: plugin=null coreApi=null (hub supports 1)
  内置锁照常工作（hub 内多端互斥不变）；要与桌面 pi 共用同一份锁：npm i -g pi-session-lock，…
```

桌面 pi 侧只剩 `pi-session-integrity`（写 `session-integrity/claims/`），
`pi-session-lock` 0.7.2 已在 2026-12-07 退役 ⇒ hub 读的 `session-locks/` 命名空间**没人写**，
`#ensureLock` 在「手机打开桌面正在跑的会话」这条路上永远拿得到锁。

## E6 主人选举原型（A lane 的可行性证据）

```
$ cd .pi/plans/session-owner-follower-20261207/prototype && node --test owner-elect.test.mjs
✔ follower 既不算写者，也不参与选举
✔ 两个活写者：按 (startedAt, pid) 稳定选，两个进程算出的结果一致
✔ 心跳过期 / starttime 对不上 = 死主，不能当 owner
✔ 指针：先到者成为主人，后者读到同一份（不产生第二个主人）
✔ 死主可接管，且接管后原主人不能靠 refresh 抢回
✔ releaseOwner 只删自己那份
✔ 并发抢指针：多次抢只可能有一个赢，输家都读到赢家
pass 7 / fail 0
```

## E7 pi 1.8.0 启动后 argv 被改写成单字 `pi`（判据陷阱）

```
$ tr '\0' ' ' < /proc/<任一本机 pi>/cmdline
pi
```

后果：任何 `pgrep -fa 'pi --mode rpc.*<session>'` 形态的判据**对桌面 pi 和 hub 子进程都恒返回 0**，
既不能证明「有」也不能证明「无」（2026-12-07 由 hub 侧真机验收独立发现，证据
`~/pi-hub-suite/pi-hub/.pi/plans/owner-attach/DEVICE-VERIFY.md` §2 Q1）。
等效读数：`~/.pi/agent/mailbox/presence/<pid>.json`（`sessionId`/`sessionFile`/`mode`）+ `readlink /proc/<pid>/cwd`。
本仓 `core.mjs` 的 `procCmdline()` 因此也只读得到 `pi`（告警里那截命令文本没有信息量，别当证据用）。
