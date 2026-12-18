# l5 — pi-session-follow 增量读（REPORT §2.3）
commit `9ddf405`（ahead=1；仅 lib/read.js、lib/overlay.js、test/follow.test.mjs）
## 改了什么 / 为什么
1. 分块读：`Buffer.alloc(整个增量)` → `CHUNK_BYTES=64*1024` 循环 readSync + StringDecoder 拼跨块半行/多字节字符（compaction 重写 200 MB 不再一次要 200 MB）。
2. entries 有界：只留末 N 条（默认 2000，`opts.maxEntries` 可覆盖）+ id→parentId 索引跨轮沿用；`activeBranch(entries, index)` 用 `evicted:true` 占位补回被裁祖先，链仍回根（transcriptLines 忽略占位）；overlay 两处补传 index。
3. 等大/变大原地重写：首 4 KiB sha256 指纹（headHash+headLen，按上轮哈希长度对齐比较，小文件变长不误判）变了就 reset；原 (ino, size 变小) 判据保留。
4. 只读不变量、fail-open 方向、导出面（index.js 不改名）未变；读失败仍返回原状态。
## 回归用例（改坏即红，各带阴性对照）
- 分块：3000 行大文件单次 readSync ≤ 64 KiB；阴性=追加一行只读那点增量（位置+长度精确断言）。
- 半行跨块/跨轮：>3 个分块的单行，无换行不消费，补齐后字节不缺；等大原地重写必须 reset，阴性=变大但头部不变的追加不 reset。
- entries 末 2000 条且 2100 链完整（100 占位）；阴性=不给 index 就在窗口边缘断链；跨轮追加仍受限（opts.maxEntries 覆盖也断言）。
- 变异验证：不分块 / 无界 / 关指纹 / 无视索引 / 不拼跨块半行，五种改法各自跑红。
## gate
`gate.sh --lane l5` pass=3 fail=0 skip=0 exit=0；`timeout -k 5 600 npm test` exit=0：
```
PASS entries 有界：只留末 N 条，带索引仍能回溯整条分支
FOLLOW: OK
OVERLAY: OK
```
## 未决项：index 无硬上限（要限需先定「丢链」策略）；同尺寸重写若只改首 4 KiB 之后的内容仍识别不了（按工单口径未扫全文）。
