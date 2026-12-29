# CHANGELOG

## 0.1.3 — 2026-12-29（heredoc 遮蔽保持等长/偏移）

- 重写 heredoc 遮蔽循环：正文行与终止行补等长空格、保留每个换行，保证 `maskQuoted` 与原串等长，redirect 命中按原串 offset 截取的 snippet 不再错位；新增回归用例。用例 28 → 29。

## 0.1.2 — 2026-12-24（detectBashMutations 拆命名 helper）

- `detectBashMutations` 拆出 `collectInPlaceHits` / `collectDdHit` / `collectTruncateHit` / `collectTeeHits` / `collectRedirectHits`（62→21 行），命中集合与 DANGER_ORDER 排序不变；用例 28 未变。

## 0.1.1 — 2026-12-24（sed in-place 判据补 `--in-place=SUFFIX`）

- `inPlaceFlag()` 的 sed 判据把 `--in-place=SUFFIX` 也认作原地编辑（与 GNU sed 一致），此前只认 `--in-place` 与短选项簇；误报/命中面不变。
- 同步 README 中 `pi-file-write-guard` 的缓存符号名 `WriteGuardConfigCache`；用例 28 未变。

## 0.1.0 — 2026-12-19

- 首发：从 `pi-file-write-guard/src/bashgate.ts` + `src/bashface.ts` 全量迁出 bash 变异面判据，收口为零 runtime 依赖
  的 L1 纯库 `pi-bash-guard`（无扩展、无 `pi.extensions`、不进 `settings.packages`；纯 `.mjs` + 手写 `.d.mts`）。
- 导出面：
  - 检测：`BASH_MUTATION_KINDS` / `DANGER_ORDER` / `defaultTmpDirs` / `maskQuoted` / `detectBashMutations` /
    `detectBashMutation` / `bashMutationReason`；
  - 开关与档位：`BASH_FACE_ENV` / `DEFAULT_BASH_KINDS` / `bashFaceModeFromEnv` / `resolveBashFaceMode` /
    `resolveBashKindMode` / `evaluateBashFace`。
- 迁移：`pi-file-write-guard` 删除 `src/bashgate.ts` / `src/bashface.ts`，改为 import 本库（保留唯一
  `tool_call` / `tool_result` 守门链与 `config.ts` 解析器）；行为（env `off` 压过配置、`dd_of`/`truncate` 硬拦、
  `sed` 首拦后 `warn_after_block` 等）逐字保持。
- 用例 28 例（`test/bashgate.test.mjs` 16 + `test/bashface.test.mjs` 12，自 `pi-file-write-guard` 迁入并改 import）。
