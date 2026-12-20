# pi-file-write-guard

阻止 pi 的 agent 把「只看到一半的文件」写回去。

pi 内置 `read` 单次最多返回 **2000 行 / 50KB**（硬编码，无设置项），而内置 `write` 是**无任何前置检查**的整文件覆盖。于是最常见的

> 读全文 → 改一处 → 整文件写回

会静默删掉第 2000 行（或字节帽）之后的全部内容——那部分从未进过模型手里。同一处缺失的检查也让 agent 能覆盖它根本没读过的文件，或把旧拷贝写回去、覆盖掉别人后来的修改。

本扩展给内置 `write` / `edit` 补上这层防护（含 `codemode` 里嵌套的调用）。

```bash
pi install npm:pi-file-write-guard
```

## 拦什么

| code | 默认 | 判据 | 防的是什么 |
| --- | --- | --- | --- |
| `truncated_write` | `block` | 目标已存在、新内容更短，且与原文件**逐行同位置吻合**（整段前缀，或 ≤2% 位置不一致） | 写回截断内容、静默丢尾 |
| `not_read` | `block` | 目标已存在、**本会话没读过**，且新内容保留的既有行**低于 `keepRatio`** | 覆盖没看过的文件（路径写错、凭记忆重写配置） |
| `modified_since_read` | `block` | 文件 mtime 越过读水位且内容 hash 变了（纯 `touch` 放行） | 把用户/别的工具/上一轮的改动冲掉 |
| `bash_mutation` | 按 kind（见下） | `bash` 命令命中改写文件的形状（`>`、`>>`、heredoc 重定向、`sed -i`、`perl -i`、`tee`、`dd of=`、`truncate`） | 绕过受闸工具改文件：既没有可审的 diff，也逃过所有读态检查 |

**自 0.5.0 起 bash 面按变异 kind 分档**（`bashKinds`）：

- `dd_of` 与 `truncate` 保持 **`block`**——覆写块设备、清空文件是这条绊线绝不能放过的一类；
- `sed_inplace`、`perl_inplace`、`redirect`、`append_redirect`、`tee` 默认 **`warn_after_block`**：同一条命令**第一次仍硬拦**，之后相同重试放行，并把一行**模型可见**的 `[write-guard warn: bash_mutation:<kind>] ...` 追加到工具结果（同时给用户一条通知）。这消掉约 3/4 的旧 `bash_mutation` 拦截（主要是 `sed -i` / `>` / `>>` / `tee`，这些本来盲重试两次就能过），同时保留第一次刹车；
- `codes.bash_mutation` 是 `bashKinds` 没列出的 kind 的兜底；**显式**写 `codes.bash_mutation` 会清掉默认按 kind 档位，所以旧的 `{"codes": {"bash_mutation": "warn"}}` / `"off"` 仍能一键降档/关掉整个 bash 面。

一条命令命中多个形状时会**全部**报出、按危险度排序（`dd_of` 先于 `sed_inplace`），所以 `dd of=/dev/sdb; sed -i x f` 不会因为 sed 被降档而漏掉 dd。只读形式（`sed -n`、`2>&1`、`/dev/null`）不标记；重定向目标**以及 `tee` 的文件参数**落在 `os.tmpdir()`/`$TMPDIR` 下、或目标本来就不存在（新建文件）也不标记——临时输出和新文件不可能覆盖别人的内容（与 `not_read` 同口径），非临时目录里的既有文件照旧标记。这些放行都要求目标**能静态解析**：要由 shell 展开的目标（`~`、`$VAR`、反引号、glob 元字符）一律照标记，因为 `> ~/.bashrc`、`> $HOME/.bashrc` 写的是真实文件，而展开前解析出的路径永远不存在。任意 shell 是图灵完备的——这是常见误用形状的绊线，不是沙箱。

`truncated_write` 是纯内容形状判定，**不依赖会话状态**，所以 `resume`、`/tree`、压缩之后依然有效——这是它排第一的原因。

**读态类 gate 默认只管 `write`**（`readGateTools`）。pi 的 `edit` 每次都会重新读文件、且要求每个 `oldText` 唯一精确命中，所以一次成功的 edit 本身就是“模型看过这块内容”的证明，读到旧副本也只会在匹配失败时无害报错。拦 `edit` 的收益为 0，代价是一次完整往返。

**`not_read` 是自证判据**：没读文件却能把它的绝大多数既有行原样写出来，只说明模型本来就掌握这些内容，所以保留 ≥ `keepRatio`（默认 50%）既有**去重非空行**的覆盖直接放行；`/tmp/x` 被不相干内容冲掉、或路径写错，照旧拦。判据按行集合比较，与位置无关，重排/重排版不误伤。

**路径键取文件的 realpath**（路径不存在时退回原样）：软链、`./` 写法、以及在大小写不敏感文件系统（APFS/NTFS）上的 `Foo.ts` / `foo.ts` 都落在同一个键上，所以用一种写法读过、用另一种写法写不会绕过 `not_read`。

拦截文案里带恢复路径，末行是便于脚本匹配的 `(write-guard: <code>)`。

## 逃逸口（不会死锁，但盲重发不放过）

- **第三次放行**（`block`）：同一 `code + 路径 + 内容` 的第三次尝试直接放行；盲目原样重发一次仍被拦。尝试计数在 `session_start` / `/tree` / 压缩时清空，不跨会话残留。
- **首拦后警告**（`warn_after_block`，bash kind）：同一条命令第一次被拦，之后相同重试放行，并在工具结果里追加一行模型可见的 `[write-guard warn: ...]`（同时通知用户）。`warn` 不做首次拦截直接警告；`off` 连判定都跳过。
- **读过要丢的部分**：`truncated_write` 下，做过 `offset ≥ 新内容最后一行` 的定位读，`block` 档首次就放行（`warn_after_block` 下首次仍拦、之后带警告放行）。
- **读了就解锁**：`not_read` 读一次即解；`modified_since_read` 重读一次即解。
- **小改用 `edit`**：`edit` 完全不受读态 gate 约束——逃出 `not_read` 最便宜的方式就是定点替换，而不是整文件重写。
- **resume 回放**：`session_start` / `session_tree` / `session_compact` 从会话分支重建读态（只读结构化字段；水位取 toolResult 时间戳，偏向不误拦）。

## 配置

全局 `<agent-dir>/extensions/write-guard.json`（默认 `<agent dir>/extensions/write-guard.json`）与项目 `<cwd>/.pi/write-guard.json` 深合并，项目优先；坏 JSON 回落默认值。两份文件按 mtime 重读（最多 1 次/秒），所以改配置不必 `/reload`；`session_start`、`/tree`、压缩时立即重读。

```json
{
  "enabled": true,
  "codes": { "not_read": "block", "modified_since_read": "block", "truncated_write": "block", "bash_mutation": "block" },
  "bashKinds": {
    "sed_inplace": "warn_after_block",
    "perl_inplace": "warn_after_block",
    "redirect": "warn_after_block",
    "append_redirect": "warn_after_block",
    "tee": "warn_after_block"
  },
  "readGateTools": ["write"],
  "keepRatio": 0.5,
  "exempt": ["**/generated/**", "/var/log/**"]
}
```

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 整体关掉 |
| `mode` | `"block"` | **0.3.4 起 deprecated**（兼容别名，仍然生效）：`"warn"` 把所有 gate（含 bash 面）降级为模型可见警告；用 `codes` 代替 |
| `codes` | 全 `"block"`（含 `bash_mutation`） | 单 gate 严重度：`block`（拦）/ `warn`（放行 + 模型可见警告）/ `warn_after_block`（首次拦、之后警告）/ `off`（跳过该门）；`warn_after_block` 建议用于 `bashKinds`，其它门也生效但拦截文案仍写「第三次」 |
| `codes.bash_mutation` | `"block"` | `bashKinds` 未列 kind 的兜底；**显式**写它会清掉默认 `bashKinds` 表，所以 `"warn"` / `"off"` 仍对整个 bash 面生效（其它三个门不受影响）；配置级 `off` 仍会跑一次检测再逐 kind 跳过（只有 env `off` 完全跳过检测） |
| `bashKinds` | `sed_inplace` / `perl_inplace` / `redirect` / `append_redirect` / `tee`：`"warn_after_block"`；`dd_of` / `truncate` 兜底到 `codes.bash_mutation`（`"block"`） | bash 面逐 kind 严重度：`block` / `warn` / `warn_after_block` / `off`；显式列出的键覆盖默认表 |
| `readGateTools` | `["write"]` | 读态 gate 作用在哪些工具上；要严格老行为就加 `"edit"` |
| `keepRatio` | `0.5` | 超过这个既有行保留率，未读覆盖视为自证、放行 |
| `requireRead` | `true` | **0.3.4 起 deprecated**（兼容别名，仍然生效）：旧别名，用 `codes.not_read` 代替 |
| `checkStaleness` | `true` | **0.3.4 起 deprecated**（兼容别名，仍然生效）：旧别名，用 `codes.modified_since_read` 代替 |
| `exempt` | `[]` | 绝对路径 glob；相对模式自动锚定为 `**/<pattern>` |

显式写了 `codes` 里的键，一律盖过旧布尔量。

这三个旧键（`mode` / `requireRead` / `checkStaleness`）**行为不变**，但第一次读到含它们的配置时会发一条 `info`
通知，指出替代键（每个进程最多一次，没 UI 就只记 diag）；属于兼容别名，当前仍生效，移除会按破坏性版本公告。

glob 由本包自实现（`src/glob.ts`），刻意不用 `node:path.matchesGlob`：后者不让 `**` 跨点号开头的路径段，`**/generated/**` 在 `~/.cache` 下会静默失效。

## 环境变量

| 变量 | 默认 | 关掉 / 改法 |
| --- | --- | --- |
| `PI_WRITE_GUARD_LOG` | 不设 = **不落任何日志文件**（磁盘上什么都不写） | 指向一个可写路径，即每做一次门禁判定追加一行，例如 `PI_WRITE_GUARD_LOG=<agentDir>/state/write-guard/guard.log`（`<agentDir>` 默认 `<agent dir>/`，目录需已存在）；不设或置空即停 |
| `PI_WRITE_GUARD_DEBUG` | 不设 = 关（完全不写 stderr） | 置 `1` 把诊断打到 stderr，但只在 `PI_WRITE_GUARD_LOG` 未设时生效；删掉变量即关 |
| `PI_WRITE_GUARD_BASH` | 不设 = 跟配置（逐 kind `bashKinds`，兜底 `codes.bash_mutation`） | `off` / `warn` / `block` 覆盖 bash 面全部 kind，其它三个门不受影响；非法值当没写（不报错） |

`PI_WRITE_GUARD_LOG` 与 `PI_WRITE_GUARD_DEBUG` 在进程启动时读一次，所以改完要 `/reload`；`PI_WRITE_GUARD_BASH` 每次 bash `tool_call` 都从环境变量读，改完立即生效（不用 `/reload`）。

模型可见的警告会作为独立的 text block 追加到 toolResult 的 `content`，形如 `[write-guard warn: <code>] ...`（1 行）；同时原样回传 `details` / `structuredContent`，且注入发生在 `isError` 早退之前（工具本身报错时提示照样送达）。block 文案保持旧前缀（`write blocked by write-guard` / `write-guard: this bash command`），所以警告不会被误算成拦截。

## 边界

- 读态类 gate（`not_read` / `modified_since_read` / `truncated_write`）只覆盖内置 `write` / `edit`（以及你自己加进 `readGateTools` 的工具）；MCP 与其它扩展的文件工具不经过这里。特别是**用 `bash`（`cat` / `sed -n`）看文件不算“读过”**，这是 `not_read` 绝大多数误报的来源，也是它让位给“保留率自证”而不是死等一次 `read` 的原因。
- bash 面只是上面那几类形状的绊线，**不是通用 shell 护栏**：`rm` / `rm -rf`、`cp`、`mv`、`git checkout` / `git reset --hard`、`install`、`chmod`，以及任意程序写文件（`python3 -c "open(f,'w')"`、`node -e ...`、`xargs ... sh -c`）都**不检测**。
- 没有“系统目录”规则：目标不存在时重定向一律放行（`/etc/foo` 不存在也一样）；`/dev/*` 重定向目标除 `dd of=` 外都豁免（`> /dev/sda` 放行，`dd of=/dev/sda` 拦）。
- 二进制（含 NUL）、>32MB 的文件跳过。图片读（jpg/png/gif/webp/bmp）也跳过：图片不给模型任何文本，所以既不算“完整读”也不算“截断读”，不会触发那条截断提示。
- 内容 hash 只对 `write` 与 ≤1MB 的完整读记录；`edit` 不记，所以 edit 后紧接着 write 同一文件只能靠 mtime 相等放行。
- 有意取舍：截断判据看内容形状，所以「截断读之后写一份完全不同的内容」放行（读态判据会误拦），「在截断视图上追加」也不拦。

## 开发

```bash
npm install
npm run check     # tsc --noEmit + node --test
npm run pack:check
```

结构：`extensions/write-guard.ts` 接 pi 事件；`src/` 是纯决策层（`config`、`glob`、`shape`、`readstate`、`replay`；bash 变异面检测与档位 import `pi-bash-guard`）；`test/` 覆盖每条规则与端到端处理器行为。

发布：手工 `npm publish`（从 tag 的提交）。见 `CHANGELOG.md`。

## 许可

MIT
