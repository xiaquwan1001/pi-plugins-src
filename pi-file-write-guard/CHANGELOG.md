# Changelog

## 0.6.5 — 2026-12-29（内容 hash 优先判改写 + 表有界 + 实例级状态）

- 读取状态有界：`replaceAll` 与 `readOffsets` 同样受 512 上限约束（按最近使用/`atSeq` 裁剪），`replayReadState` 回放时即裁剪，不再无界增长。
- 同 mtime 或保留时间戳的改写不再一律放行：条目带 `contentHash` 且文件 ≤1MB 时直接比对内容 hash（不同即 `modified_since_read`），覆盖同毫秒改写与 `cp -p`/`touch -r`；无 hash 条目（回放/ranged/truncated）保持原 mtime 语义。
- 扩展内可变状态（readstate 表、尝试计数、警告记忆、配置缓存等）迁入 `export default function(pi)` 闭包，同进程多宿主实例互不串用。用例 73 → 83。

## 0.6.4 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.6.3 — 2026-12-24（ConfigCache 方案 B-lite：缓存机制改复用 pi-plugin-kit 原语）

- `src/config.ts`：`WriteGuardConfigCache` 内部改用 `pi-plugin-kit#createFingerprintCache`（实例级 key+mtime 指纹快照、1s 节流不变）；`writeGuardConfigFingerprint` 改为委托 `pi-plugin-kit#fileFingerprint` 的薄包装。构造选项 `now`/`mtimeOf`/`load` 与 `get`/`invalidate` 接口不变。
- 本包配置语义不变：key=cwd、仅两文件 mtime 指纹（不含 env）、`CONFIG_RELOAD_MIN_INTERVAL_MS=1000` 节流、缺/坏配置静默回落 `{}`。
- 依赖 `pi-plugin-kit` 下限 `^0.6.8` → `^0.6.16`；行为零变化，用例数不变（73）。

## 0.6.2 — 2026-12-24（内部符号改名：消除与 pi-bash-timeout 的同名异义）

- 仅内部符号改名：`src/config.ts` 的 `ConfigCache` → `WriteGuardConfigCache`、`ConfigCacheOptions` → `WriteGuardConfigCacheOptions`、`configPaths` → `writeGuardConfigPaths`、`configFingerprint` → `writeGuardConfigFingerprint`，并同步本包调用点（`extensions/write-guard.ts`、`test/config.test.ts`）；注释补充缓存语义（cwd+mtime 指纹、1s 节流、缺/坏配置静默回落 `{}`、不含 env）。
- 行为零变化；用例数不变（73）。

## 0.6.1 — 2026-12-20（版本漂移修复：补发已合并的 L1 迁移内容）

- 补发内容：`src/config.ts` 等 592e83c 已合并改动（pi-bash-guard L1 迁移）随本版进入 npm tarball；无新增行为变化。

## 0.6.0 — 2026-12-19（bash 变异面判据迁 L1 库 `pi-bash-guard`）

- 新增依赖 `pi-bash-guard`（`^0.1.0`）：`src/bashgate.ts` + `src/bashface.ts` 全量迁入 L1 库 `pi-bash-guard@0.1.0`（零 runtime 依赖、无扩展、不进 `settings.packages`），本包删除旧两文件并改为 import：
  - `extensions/write-guard.ts` import `evaluateBashFace` / `BashMutationKind`；
  - `src/config.ts` import `BASH_MUTATION_KINDS` / `DEFAULT_BASH_KINDS` / `BashMutationKind` / `CodeMode`（re-export 类型），不再保留第二份实现或默认档位表。
- 保留不变：唯一 `tool_call` / `tool_result` 守门链、`GuardConfig` / `ConfigCache` / `attempts` / `pendingWarns` / `releaseOrBlock` / `rebuild`；行为逐字保持（env `PI_WRITE_GUARD_BASH=off` 压过配置、`dd_of`/`truncate` 硬拦、`sed` 首拦后 `warn_after_block`）。
- 用例：bash 侧 28 例迁到 `pi-bash-guard`（bashgate 16 + bashface 12）；本包 100 → 73（config 新增 1 条解析器/不读 env 断言，其余不动）。

## 0.5.9 — 2026-12-19（过时 legacy 配置说明清理）

- 修正 `mode` / `requireRead` / `checkStaleness` 的过时文案：不再声称「0.4 删除」（当前 0.5.8 仍保留兼容），统一注明「兼容别名、仍然生效，移除按破坏性版本公告」；涉及 `src/config.ts` 类型注释、`extensions/write-guard.ts` 注释/通知、`README.md` / `README.zh-CN.md`。
- README 配置示例移除 legacy `mode` 键（配置表仍保留说明）；解析与行为不变，测试不回归。

## 0.5.8 — 2026-12-19（`hashText` 走 kit `sha256Hex`）

- `src/readstate.ts#hashText` 改调 `pi-plugin-kit#sha256Hex`（去 `node:crypto` 本地实现）；无行为变化；用例 100 未变。


## 0.5.7 — 2026-12-19（注释清理）

- 清理 `src/readkind.ts` 注释（fail-closed 判据与 why 保留）；无代码/行为变化；用例 100 未变。

## 0.5.6 — 2026-12-19（发布面补 docs）

- `files` 补 `"docs"`（README 引用 `docs/demo.png`，此前 tarball 缺图）；无代码/行为变化；用例 100 未变。

## 0.5.5 — 2026-12-19（`globToRegExp` 下沉 pi-plugin-kit）

- 本地 `globToRegExp` 实现删除改 import kit（行为等价，`matchesAnyGlob` 保持）；kit 依赖下限抬到 `^0.6.8`；用例 100 未变。

## 0.5.4 — 2026-12-18（内部依赖改 caret 范围）

- 内部依赖改为 caret 范围（`^x.y.z`；仅在内部 API 不兼容变更时抬下限，不再精确 pin）；无代码/行为变化；用例 100 未变。

## 0.5.3 — 2026-12-18（描述/README 刷新）

- kit pin 0.6.7（无代码/行为变化）；用例 100 未变。

## 0.5.2 — 2026-12-18（capability-converge3 收口）

- repin kit 0.6.6（无代码/行为变化）；用例 100 未变。

## 0.5.1 — 2026-12-18（repin）

- 依赖 pin 同步：`pi-plugin-kit` 0.6.1→0.6.5（无代码/行为变化）。
- 用例 100（未变）。

## 0.5.0 — 2026-12-18

**Changed：bash 面档位 B——按 kind 分档、warn 模型可见、首拦后警告**

- `src/config.ts`：新增 `bashKinds: Partial<Record<BashMutationKind, CodeMode>>`（`block` / `warn` /
  `warn_after_block` / `off`），`codes.bash_mutation` 作兜底；默认 `dd_of` / `truncate` 保持 `block`，
  `sed_inplace` / `perl_inplace` / `redirect` / `append_redirect` / `tee` 默认 `warn_after_block`。
  显式写 `codes.bash_mutation` 仍可一键覆盖整个 bash 面（清掉默认 kind 表），旧配置
  `{"codes":{"bash_mutation":"warn"|"off"}}` 行为不变；旧 deprecated `mode:"warn"` 现在也覆盖 bash 面
  （`bashface.ts` 里 `config.mode==="warn"` 直接返回 `warn`，与 write/edit 面行为对齐）。
- `src/bashgate.ts`：`detectBashMutations` 收齐全部命中并按危险度排序（`dd_of` 先于 `sed_inplace`，
  `dd of=/dev/sdb; sed -i x f` 不再漏检 dd）；`detectBashMutation` 保留为取首个命中的兼容包装；
  `tee` 的文件参数套用与重定向相同的 `isExemptTarget` 口径（临时根/新文件放行），`truncate` 仍不豁免。
- `extensions/write-guard.ts`：`warn` 改为**模型可见**——`tool_call` 按 `toolCallId` 登记 pending
  提示，`tool_result` 在 `isError` 早退之前把一行 `[write-guard warn: <code>] ...` 作为独立 text
  block 追加到 `content`，原样回传 `details` / `structuredContent`；`warn_after_block` = 同一命令/
  内容第一次硬拦、之后只警告；`rebuild()` 清空 `attempts` 与 pending 警告（不再跨会话残留）。
  block 文案与两个前缀保持不变，现有拦截口径不会把 warn 误算成 block。
- `scripts/plugin-review.mjs` + `docs/plugin-review.md`：新增 `warns` 计数桶（toolResult 独立 text
  block 以 `[write-guard warn: <code>]` 开头、只认 write/edit/bash 面），`CACHE_VERSION` 3 → 4，
  selftest 夹具与断言同步。
- 文档：两个 README 更新默认档位 / 配置表 / 逃逸口 / 边界（补「不拦 `rm`/`cp`/`mv`/任意程序写」、
  「没有系统目录规则」、「`/dev/*` 重定向豁免而 `dd of=/dev/*` 仍拦」），并修正
  `PI_WRITE_GUARD_BASH` 的生效时机（每次 bash `tool_call` 都从 env 读，不用 `/reload`；只有
  `PI_WRITE_GUARD_LOG` / `PI_WRITE_GUARD_DEBUG` 是进程启动读一次）。
- 用例 88 → 99（config +2、bashgate +2、bashface +3、guard +4：warn 模型可见 / details 与
  structuredContent 保留 / isError 仍注入 / 首拦后警告 / 重建清 attempts 与 pending）。
- 复核修补：`bashMutationReason` 的逃生口文案按实际档位生成（`block` 保留「第三次放行」原句，
  `warn_after_block` 改为「下一次重发会以警告放行」）；`informed` 放行收窄到 `mode === "block"`，
  `warn_after_block` 不再静默放行；用例 99 → 100（新增 informed + warn_after_block 边界 1 例）。

## 0.4.5 — 2026-12-18

- 修 `sed -i` / `perl -i` 误报（`src/bashgate.ts`）：旧实现在**整条命令**的 token 列表里找 `-i*`，
  `sed -n … | grep -iE`、`find … -iname`、`xelatex -interaction=…`、`git rebase -i` 都被判成
  `sed_inplace`。2026-12-18 全量回放（近 30 天 951 条 bash_mutation 拦截）实测：380 条 `sed_inplace`
  里 141 条是误报（近 7 天 273 条里 112 条，占全部拦截 14%）。
  - 现在只在同一个 simple-command 段、且只看 sed/perl **自己的 option 段**（遇第一个非 `-` 参数即停，
    `-e`/`-f` 的值跳过）；`-i` 只认 `-i`、`--in-place`、`-i.bak`（点后缀）、`-iE`/`-ni`/`-pi` 短簇，
    不认 `-iname`/`-interaction`。
  - 行为不变：真正的 `sed -i`、`perl -i`、`xargs sed -i`、`find -exec sed -i` 照旧拦。
- 用例 87 → 88（新增「`-i` 只在 sed/perl 自己的 option 段里」分组：5 条误报必放 + 5 条真 in-place 必拦）。

## 0.4.4 — 2026-12-13

- 发布本版把「未发布」的 bash 面带进 npm：新增 `src/bashface.ts`（把「绕过 write/edit 门」的那一面从扩展里
  抽出来：判据、档位、理由都在这里，扩展只剩「拿 verdict → releaseOrBlock」），可用 `PI_WRITE_GUARD_BASH=off` 整块关。
- 依赖 `pi-plugin-kit` 0.6.1。

### bash 面独立成可选面（独立开关）（随本版发布）

- 新增 `src/bashface.ts`：把「绕过 write/edit 门」的那一面从扩展里抽出来（判据、档位、理由都在这里），
  扩展只剩「拿 verdict → `releaseOrBlock`」。与另外三个门是**两个 threat model**，现在能整块关：
  - 进程级 `PI_WRITE_GUARD_BASH=off|warn|block`（优先于配置，属「这次运行」）；
  - 配置级 `codes.bash_mutation`（原有键，`off` = 连检测都不跑）。
- 行为不变：默认仍是 `block`；同一命令第三次放行的逃生门仍在 `releaseOrBlock`，未复制。
- 用例 78 → 87（新增 `test/bashface.test.ts`：env/配置两级开关、env 优先、非法值当没写、
  非变异/空命令不制造噪音、`enabled:false` 连本面一起关、env 只影响本面且配置解析不读 env）。

## 0.4.3 — 2026-12-12

- 纯重发（门禁判据与 hook 无变化）：依赖 `pi-plugin-kit` 0.5.0 → 0.6.0；0.4.2 之后改的
  `description`（明写「默认 block、可用 `codes` 降为 warn/off」）与中英 README 的 env 表随本版进入 npm 包。

## 0.4.2 — 2026-12-11

- 依赖 repin：`pi-plugin-kit` 0.4.0 → 0.5.0（代码无变化；0.5.0 新增 `rotateLogUnique`/`expandHome`，本包不用，
  但 kit 只有一份，避免 npm 树里同时出现 0.4.0 与 0.5.0 两份）。

## 0.4.1 — 2026-12-10

**修复：图片读被当成「截断读」**（`read /tmp/vivo-install-bottom.png` 触发那条 fail-closed 提示）

- 现象：`read` 一张图（720×712 PNG）后弹「这次 read 的结果没带截断信息，按「截断」处理」。宿主对图片读只返回
  image block + note，`details` 里根本没有 `truncation`（模型不支持图像时最多带 `imageUnsupportedByModel`），
  于是 0.3.5 的 fail-closed 规则把「压根没有文本可截断的读」判成了截断。
- 修：`src/readkind.ts` 新增 `isImageRead(content, details)`，只看结构化字段（内容里的 `type: "image"` 或
  `details.imageUnsupportedByModel`），**不认** 「Read image file [image/png]」这类文案（措辞会变）。命中就不记录
  读态、也不发那条提示；`src/replay.ts` 同口径（会话恢复时不把图片读回放成 `truncated`）。文本读的 fail-closed
  规则一格未动。
- 测试 +5（73 → 78）：`isImageRead` 三例（含阴性对照：文本读、字符串形态的文案都不算图片）、
  `test/guard.test.ts` 新增「图片读零通知」——**排在**缺 `details` 那例之前，所以它一旦误占掉那条一次性提示，
  后一例就红；`test/replay.test.ts` 新增图片读不回放成读态。

## 0.4.0 — 2026-12-10

**Changed：`codes.bash_mutation` 默认由 `warn` 翻 `block`**（先修临时目录口径，见下）

- 普查实测（236k 条历史 bash 命令回放，`TMPDIR` 被指到 `~/.cache/<私有目录>`）：只把临时根当 `os.tmpdir()` 时，
  `/tmp/**` 的既有文件会被当成「非临时目标」⇒ 命中 14,040 条；其中字面落点在 `/tmp`、`/var/tmp` 的
  有 8,022 条（57%）。直接翻 block 就是这批量的误杀。
- 修：临时根缺省改为 `[$TMPDIR, /tmp, /var/tmp]`（`defaultTmpDirs()`，每次现算、不缓存）；
  字面前缀已在临时根下且无 glob/`..` 的展开写法（`> /tmp/$b.log`）也放行；`..` 一律 fail-closed；
  `dd of=/dev/**` 即使不存在也必须拦（覆盖设备节点）。`dd of=` 与重定向共用一套豁免（`isExemptTarget()`）。
- 回放读数：命中 14,040 → **6,018**（flipped 8,022 条**全部**是 `/tmp`、`/var/tmp` 目标；
  残余里字面 `/tmp` 目标的只剩 4 条，2 条是 `~/tmp/**`（家目录，不是临时区）、2 条带 glob，按设计 fail-closed）。
- 用例 +1（73）：`TMPDIR` 指到别处时 `/tmp`、`/var/tmp` 仍是临时根；`/tmp/*.log`、`/tmp/../etc`
  与 `dd of=/dev/sdb` 的阴性对照仍在拦。

## 0.3.7 — 2026-12-09

- **LICENSE 署名统一为 `Qianhui Xu`**（原写的是本机 unix 账户名那种拼法，与其它 11 包不一致）。
- 元数据补齐：`package.json` 补 `author`（12 包里唯一缺的一个）；`peerDependencies["@earendil-works/pi-coding-agent"]`
  `"*"` → `">=1.8.0"`（按实测最低可用版本收紧）；删 `/.gitlab-ci.yml`（仓内无引用，CI matrix 已覆盖同一 job）。

## 0.3.6 — 2026-12-09

- `src/glob.ts` 的注释示例改为 `~/.cache/...`（原示例带本机风格绝对路径）；README 的 `~` / `$HOME` 说明不变。
- `description` 补上 bash 变异告警（`bash_mutation`）这半个产品面。
- **发布面（无代码变化）**：`homepage` / `bugs` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`（此前指向私有开发仓，npm 页面上的链接对读者是 404）。
- 依赖 pin：`pi-plugin-kit` 0.2.1。

## 0.3.5 — 2026-12-09

- **`readGateTools: ["edit"]` 现在真的启用 `not_read`（2026-12-07 审计 P1-4）**：`not_read` 的判据是
  `cfg.requireRead && isWrite`，而 `modified_since_read` 用的是 `readGatesApply` ⇒ README 承诺的 strict 模式
  只严了一半：把 `edit` 加进 `readGateTools` 挡不住「未读就全量覆盖」。现在两道读闸同口径。
  `test/guard.test.ts` 补一例：`readGateTools:["write","edit"]` 下未读就 `edit` 覆盖整份文件被 `not_read`
  拦住、读过即放行（71 → 72）。
- 内部：`rebuild()` 的 `getBranch() as unknown as …` 双重断言删掉。`src/replay.ts` 的 `SessionEntryLike`
  去掉 `[key: string]: unknown`（只声明回放真正读的字段）后，宿主 `SessionEntry[]` 直接可赋 —— 与 `pi-undo`
  的「形参只声明用到的形状」同法。行为不变。
- 内部：工具函数（agent 目录 / JSON 原子写 / 日志轮转 / `/proc` starttime 等）改由 `pi-plugin-kit` 提供（行为不变）。
- **测试框架统一到 `node:test`（§2.11a）**：8 个 vitest 文件 1:1 迁到 `node:test`（`vi.spyOn` →
  `mock.method`、`vi.useFakeTimers("Date")` → `mock.timers.enable/setTime`、`expect` → `assert`），
  用例数不变（68 → 71，新增的全是 §3.4 的）。删 `vitest.config.ts` 与 `vitest` devDependency，
  `npm run check` = `tsc --noEmit` + `node --test 'test/*.test.ts'`（Node 22.19 直接剥离类型，无需编译）。
  为让「剥离类型」跑得动，`ConfigCache` / `ReadStateTable` 的参数属性改成显式字段（行为不变）。
- **legacy 配置键标注 deprecated（§3.4）**：`mode` / `requireRead` / `checkStaleness` 三个键加 `@deprecated
  since 0.3.4`（0.4 删除），行为不变。第一次读到含这三个键的配置时，发一条 `info` 通知说明替代键
  （`mode` → `codes`、`requireRead` → `codes.not_read`、`checkStaleness` → `codes.modified_since_read`），
  每个进程最多一次；没有 UI 时只写 diag。新增 `readRawConfig` / `deprecatedConfigKeysIn` / `DEPRECATED_CONFIG_KEYS`。
- `repository` 改指 monorepo（`https://github.com/xiaquwan1001/pi-plugins` + `directory: "pi-file-write-guard"`）
  并补 `exports`；`homepage`/`bugs` 同步；README 配置表标出 deprecated 键。

- `dependencies["pi-plugin-kit"]` 0.1.0 → **0.2.0**（本机同批发布）：kit 0.2.0 新增 `mergeBatch()`，精确 pin 旧版会在同一 install 里并存两份 kit；本包只用到旧叶子函数，行为不变。

## 0.3.4 — 2026-12-06

- **改配置不用再 `/reload`**：配置的进程级缓存加了 mtime 判据——距上次检查满 1 秒才重新比对两份配置文件的
  mtime，变了才重读；`session_start`/换树/压缩仍立即重读（跳过那 1 秒窗口）。此前改了 `.pi/write-guard.json`
  不 `/reload` 不生效，看着像「配置没写对」。
- **路径键走 realpath**：`normalizeKey` 在路径存在时先归一到真实路径（取不到再退回原样，win32 仍小写化），
  软链、`./`、以及大小写不敏感文件系统上的 `Foo.ts`/`foo.ts` 现在是同一个键。此前只有 win32 小写化，
  「读 `Foo.ts`、写 `foo.ts`」能绕过 `not_read`。
- **bash 重定向只拦「可能覆盖别人」的写入**：目标落在 `os.tmpdir()`/`$TMPDIR` 下、或目标本来就不存在
  （新建文件）都放行，与 `not_read`「新文件不可能覆盖别人」同口径；非临时目录里的既有文件照旧检出。
  配 `bash_mutation: block` 时 `cmd > /tmp/x.log`、`node bench.mjs > out.txt` 不再被拦三次。
- **上面两条放行要求目标能静态解析（复核修正）**：`~`、`$VAR`、反引号、glob 目标要由 shell 展开，静态拼出的
  `<cwd>/~/…` 不是真正落点、`exists()` 必为假 ⇒ `echo hi > ~/.bashrc` 曾被整条放过。现在命中这些元字符即按
  变异处理（fail-closed），再走临时目录/新文件豁免；可静态解析的新文件与临时文件照旧放行。
- 测试 56 → 68 条：config 热重载 3、路径键 1、重定向 12（含「需 shell 展开的目标」与「静态可解析的新文件/临时
  文件」两条正反用例）、guard 端到端 3（不 `/reload` 生效、软链别名、bash 放行）。

## 0.3.3 — 2026-12-05

- **诊断不再往 stderr 裸写**（实机反馈：「warning 跑到输入框那一栏」）。pi 的 TUI 不接管
  `console`/`stderr`，所以 `console.error` 会直接把文字盖在 Working 状态行/输入区上；截图上那行
  `[write-guard] read result carries no details.truncation …` 就是这么来的。
  现在统一走 `diag()`：`PI_WRITE_GUARD_LOG=<file>` 落文件、或 `PI_WRITE_GUARD_DEBUG=1`（且没设文件）
  才走 stderr；用户可见的提示一律 `ctx.ui.notify`（pi 渲染在聊天流里）。
  `read` 结果缺 `details.truncation` 的那条一次性提示改成了 `info` 通知。
- 测试：`test/guard.test.ts` 新增一格（通知走 `ui.notify`、`console.error` 零调用）。

## 0.3.2 — 2026-12-05

- **响亮失败（fail-closed）**：`read` 结果没带 `details.truncation` 时按「截断」而不是「看过全文」处理。
  谁会看到：只有「`read` 之后文件又被改过、然后再 `write`」这一种情形——现在会被 `modified_since_read` 拦下来
  （此前放行，可能悄悄回退别人的修改）；首次发生时另报一行 stderr 说明原因。同一规则现在只有 `src/readkind.ts` 一份。

## 0.3.1 — 2026-12-05

- **bash_mutation 不再对引号里的 `>` 误报**：匹配前先把单/双引号正文与 heredoc 正文抹成等长空格
  （`maskQuoted`），所以 `git commit -m "fix: a > b"`、`rg "foo>bar" src/`、
  `echo "SELECT * FROM x > 3"` 不再被判成文件变异（默认 warn 也不该有这噪声；设成 block 时会拦正常命令）。
  真正的重定向照旧命中（包括紧跟在引号段后面的 `> real.txt`、以及 heredoc 自己的 `> conf.ini`），
  snippet 仍从原文切片，可读。
- `BashMutation.kind` 联合类型里重复的 `"tee"` 去掉。
- 测试 4 → 7 条（引号误报的阴性/阳性各一组）。

## 0.3.0 (2026-11-23)

- `bash_mutation` gate: recognise file-mutating bash shapes (`>`, `>>`, heredoc redirect, `sed -i`,
  `perl -i`, `tee`, `dd of=`, `truncate`) and mark them. This is the bypass path that made the write/
  edit gates movable: the same bytes via bash got neither the reviewable diff nor any gate. Defaults
  to `warn` (notify and run); set `codes.bash_mutation: "block"` to stop them, with the usual
  third-identical-attempt release so nothing deadlocks. Read-only forms (`sed -n`, `2>&1`,
  `/dev/null`) are not flagged. Detection lives in the pure module `src/bashgate.ts`.

## 0.2.0 (2026-11-23)

Fixes the "only wanted to change three lines, got blocked anyway" friction. Three of the four changes
are behaviour defaults; the old behaviour is still reachable through config.

- `edit` is no longer gated by `not_read` / `modified_since_read`. pi's `edit` re-reads the file and
  requires a unique `oldText` match, so the gate protected nothing and cost a round trip; the block
  message used to advertise `edit` as the escape hatch while blocking it too. Restore with
  `readGateTools: ["write", "edit"]`.
- `not_read` is now self-evidencing: an unread overwrite that keeps at least `keepRatio` (default 0.5)
  of the file's distinct non-blank lines is allowed, because reproducing those lines proves the model
  knew them. A blind clobber and a path typo still block. Tune with `keepRatio`.
- Per-gate severity via `codes: { not_read | modified_since_read | truncated_write } = block | warn | off`;
  `off` skips the gate's file I/O and hashing too. `requireRead` / `checkStaleness` remain as aliases
  and an explicit `codes` key wins over them.
- Block messages rewritten: the `not_read` text no longer points at a gate that blocks `edit`, and it
  reports the measured survival ratio.

## 0.1.0 (2026-11-15)

- Published as `pi-file-write-guard` (`pi-write-guard` is blocked by an unrelated unpublished
  package on the registry).

- `truncated_write`: block writing back a truncated read (content-shape detection, no session state,
  survives resume/compaction).
- `not_read`: block overwriting an existing file that was never read in this session.
- `modified_since_read`: block writing a stale copy (mtime watermark + content hash, pure touch allowed).
- Read-state replay from the session branch on `session_start` / `session_tree` / `session_compact`.
- Escapes: third identical attempt released; tail read releases the first truncation block; re-read
  unlocks the other two. Blind identical retries stay blocked.
- Config via `<agent-dir>/extensions/write-guard.json` + project `.pi/write-guard.json`
  (`enabled`, `mode`, `requireRead`, `checkStaleness`, `exempt`).
- Own glob matcher whose `**` crosses dot-prefixed segments.
