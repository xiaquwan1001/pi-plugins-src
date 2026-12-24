# pi-bash-guard

**bash 变异面判据的唯一实现面（L1 库）**：把「bash 命令里的文件变异形状检测」与「这一面怎么按 env / 配置分档」
收口成一个零 runtime 依赖的纯函数库。

本包只有库面：无 `extensions/`、无 `pi.extensions`、不注册 tool / command / 事件、不进 `settings.packages`。
零 runtime 依赖（只用 `node:` 内置）、无 `@earendil-works/*` 导入、纯 `.mjs` + 手写 `.d.mts`。

## 安装

作为本仓 workspace 的库依赖使用（不进 `settings.packages`，不单独安装）：

```bash
npm install -w pi-file-write-guard
```

## 用法

```js
import {
  BASH_FACE_ENV,
  DEFAULT_BASH_KINDS,
  detectBashMutations,
  detectBashMutation,
  evaluateBashFace,
} from "pi-bash-guard";

const hits = detectBashMutations("sed -i 's/a/b/' f.txt > out.log", { cwd });
// hits = [{ kind: "redirect", snippet: "> out.log" }, { kind: "sed_inplace", snippet: "sed -i" }]

const verdict = evaluateBashFace({ command, config, cwd, env: process.env });
// verdict = { mutation, mode, reason } 或 null（不是变异 / 整面关了 / 命中 kind 全 off）
```

## 导出面

### 检测（纯函数，字符串进 → 命中出）

- 常量：`BASH_MUTATION_KINDS`（7 个 kind：`redirect` / `append_redirect` / `sed_inplace` / `perl_inplace` /
  `tee` / `dd_of` / `truncate`）、`DANGER_ORDER`（多形状同时命中时的取用顺序：`dd_of` 最危险，先于 `sed_inplace`）。
- `defaultTmpDirs()`：默认临时根 `[os.tmpdir(), "/tmp", "/var/tmp"]` 去重归一；每次现算（尊重测试里的 `TMPDIR` 变化）。
- `maskQuoted(command)`：把引号正文与 heredoc 正文抹成等长空格（保留偏移，便于回切 snippet）。
- `detectBashMutations(command, options?)`：收齐全部命中并按 `DANGER_ORDER` 排序；
  `options = { cwd?, exists?, tmpDirs? }`。
- `detectBashMutation(command, options?)`：第一条（最危险）命中，或 `undefined`。
- `bashMutationReason(command, mutation, mode = "block")`：给模型的完整理由；逃生提示随档位变化
  （`block` 说第三次放行，`warn_after_block` 说下一次带警告放行，`warn` 说重跑只警告）。

### 开关与档位

- `BASH_FACE_ENV = "PI_WRITE_GUARD_BASH"`：进程级开关名。
- `DEFAULT_BASH_KINDS`：默认按 kind 档位表（`sed_inplace` / `perl_inplace` / `redirect` / `append_redirect` / `tee`
  = `warn_after_block`；`dd_of` / `truncate` 不在表里，落 `codes.bash_mutation` 兜底，默认 `block`）。
- `bashFaceModeFromEnv(env?)`：只认 `off` / `warn` / `block`；空 / 未设 / 写错 ⇒ `undefined`（不覆盖配置，不报错）。
- `resolveBashFaceMode(config, env?)`：env 优先，其次 legacy `mode: "warn"`，最后 `codes.bash_mutation`。
- `resolveBashKindMode(config, kind, env?)`：env（整面覆盖）> legacy `mode: "warn"` > `bashKinds[kind]` >
  `codes.bash_mutation` 兜底。
- `evaluateBashFace({ command, config, cwd, env? })`：返回 `null` 或 `{ mutation, mode, reason }`
  （最危险的非 `off` 命中）。`config` 需含 `enabled`、`mode`、`codes.bash_mutation`、`bashKinds`；
  `pi-file-write-guard` 的 `GuardConfig` 结构兼容。

## 豁免口径（检测层）

- 重定向 / `tee` 文件参数 / `dd of=` 共享同一套豁免：目标在临时根下（`os.tmpdir()` + `/tmp` + `/var/tmp`）放行；
  目标不存在（新建文件）放行；`dd of=/dev/*` 不吃豁免（覆盖块设备硬拦）。
- 需要 shell 展开的目标（`~`、`$VAR`、反引号、glob）判不了落点 ⇒ fail-closed 按变异处理；
  只有字面前缀已在临时根下且无 glob/`..` 的展开写法（`> /tmp/$b.log`）才放行。
- `-i` 只在 sed/perl 自己的 option 段里找（`sed -n … | grep -i`、`find -iname` 不算 `sed -i`）。
- `truncate` 命中即报；`dd` 需带 `of=<target>`。

## 迁移关系

- `pi-file-write-guard`：`src/bashgate.ts` + `src/bashface.ts` 全量迁入本库并删除；`extensions/write-guard.ts`
  改为 import `evaluateBashFace` / `BashMutationKind`；`src/config.ts` 改为 import `BASH_MUTATION_KINDS` /
  `DEFAULT_BASH_KINDS` / `BashMutationKind` / `CodeMode`，不再保留第二份实现或默认表。
- `pi-file-write-guard` 保留唯一的 `tool_call` / `tool_result` 守门链与 `config.ts` 的 `GuardConfig` /
  `WriteGuardConfigCache` / `attempts` / `pendingWarns` / `releaseOrBlock` / `rebuild`。

## 排障 / 已知限制

- 命中 `dd_of` / `truncate` 默认 `block`：块设备覆盖 / 清空文件是这一面绝不放过的情况；`sed`/`perl`/`redirect`/`tee`
  默认 `warn_after_block`（首次拦，之后警告）。
- `PI_WRITE_GUARD_BASH=off` 直接压过所有配置（连检测都不跑）；配置级 `codes.bash_mutation: "off"` 仍跑检测但全部放行。
- 任意 shell 图灵完备，检测是绊线不是沙箱：false negative 是预期；它只认常见意外形状。
- `BashMutationKind` 之外的 `kind` 不被识别；`bashKinds` 里非法档位由 `pi-file-write-guard` 的配置解析器忽略。
