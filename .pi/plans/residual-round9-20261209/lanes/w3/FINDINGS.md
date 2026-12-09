# lane w3 — FINDINGS（门禁判据 lane，读数真源在 `LANE.md` §⑥⑦⑧）

> 本文件是 PLAN 验收锚点 3 要求的固定文件名；逐条分类表与阴性控制只在 `LANE.md`，避免两份漂移。

- 结论：4 个 `gate.sh` 整改，无判据放宽；唯一语义变化是「只靠注释命中的判据现在如实判红」。
- 读数：round7 门 72/0/13（改前后相同）、存档门 **37/2 → 39/0**、`wechat-mailbox-retire --lane A` 9/0、
  `--lane w3` rc=0、`--selftest` rc=0。
- 阴性控制：注释掉 `settle.ts:242` 唯一代码行 ⇒ 新 `hasgrep_code` 红、旧裸 `hasgrep` 假绿（w3 结论成立，
  reviewer 2c 独立复现）；存档门 pin 改回 `=='0.1.0'` ⇒ 红。
- 待裁定：原文「在 settle.ts 注释里注入 `pendingSeq`」无效（判据扫整目录、`runtime.ts` 有真代码命中），
  已在 §⑧ 改成「注释掉唯一代码行」的写法；建议写进下一轮 LANE 模板。
