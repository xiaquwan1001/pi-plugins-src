# pi-project-rules

项目内「规则」注册表 + 工具调用前引导 + 单次人工确认 + 规则面写保护（pi 扩展 + 确定性 CLI）。

## 是什么

- 项目把操作准则放在版本化的 `.pi/rules/registry.json` 与 `.pi/rules/docs/*.md`（可随仓 review）。
- 命中规则时，`tool_call` 先要求通过 `read` 完整读过准则文档（路径 realpath + 当前活跃上下文全文比对；截断/offset/文档改 1 字节都不算），
  再按 action 决定是否需要**单次**人工 confirm（绑定本次调用指纹；不产生会话级免确认态）。
- `.pi/rules/**` 的 write/edit 与改写规则面的 bash 命令始终需要人类确认（默认 meta 规则，不可撤下）。
- 规则被删/禁用/放宽/改文档 ⇒ CLI `diff`/`audit` 判红，除非存在匹配当前 stateHash 的人类确认台账；扩展在会话内发现外部改写会进入 TAMPERED fail-closed。
- CLI 与扩展共用 `src/engine.mjs`（同一份 schema/matcher/哈希/漂移判据）。

## 安装

扩展面（`pi.extensions: ./extensions/project-rules.ts`）按 pi 包安装，CLI `project-rules` 随包提供：

```bash
pi install npm:pi-project-rules
```

配置在 `<agentDir>/project-rules/config.json`（`<agentDir>` 由 `PI_CODING_AGENT_DIR` 决定，未设时默认 `~/.pi/agent`）：
`{ "enabled": true, "confirmTimeoutMs": 120000 }`（`confirmTimeoutMs` 夹在 1s–600s）；无其它环境变量。

## 用法

```bash
# 校验 schema + 准则文档 sha256（缺注册表/空规则 ⇒ 77 诚实 SKIP）
project-rules validate --cwd /path/to/repo

# 写基线快照 .pi/rules/snapshot.json
project-rules snapshot --cwd /path/to/repo

# 相对快照的漂移：remove/disable/weaken/doc 变更无人类确认台账 ⇒ rc=1
project-rules diff --cwd /path/to/repo

# 校验 + 漂移 + 审批台账读数
project-rules audit --cwd /path/to/repo

# 内置阴性控制（临时夹具）
project-rules selftest
```

退出码：`0` PASS / `1` FAIL / `77` 诚实 SKIP（无注册表、空规则、无快照）/ `2` 用法或环境错。

## 注册表

```jsonc
{
  "schema": "pi-project-rules/1",
  "version": 1,
  "revocation": { "policy": "human-required" },
  "rules": [{
    "id": "npm-publish",
    "title": "npm 发布/回滚",
    "enabled": true,
    "doc": { "path": ".pi/rules/docs/npm-publish.md", "sha256": "<64hex>" },
    "match": [
      { "tool": "bash", "commandRegex": "(^|[;&|]\\s*)npm\\s+publish\\b" },
      { "tool": "write", "pathGlob": ".github/workflows/publish*.yml" }
    ],
    "action": "read_doc_then_confirm",
    "approval": { "timeoutMs": 120000, "failClosed": true },
    "reason": "发布与回滚影响面大，先读 runbook"
  }]
}
```

- `action`：`read_doc` / `confirm` / `read_doc_then_confirm` / `block`。
- `doc.path` 必须是仓库内相对路径（realpath 在仓库根内、普通文件），上限 48 KiB / 1900 行（超过会被 pi `read` 截断而无法满足阅读门）；`doc.sha256` 与现算不一致即校验失败并视为规则变更。
- `match` 是 OR；单条 matcher 内条件 AND。`bash` 的 `--help` / `--dry-run` 放行（命令含分隔符时不放行）。
- 本机配置 `<agentDir>/project-rules/config.json`（默认 `~/.pi/agent` 下的 `project-rules/config.json`）只控制开关/确认超时（`{ "enabled": true, "confirmTimeoutMs": 120000 }`），不放项目规则。
- 审批台账与审计：`<agentDir>/state/project-rules/approval-ledger.jsonl` / `<agentDir>/state/project-rules/audit.jsonl`；没有仓库快照时，扩展在 `<agentDir>/state/project-rules/baselines/<rootHash>.json` 留自动基线用于跨会话漂移检测。
- 台账由同 uid 可写、可伪造，`diff`/`audit` 的「已有人类确认台账」只是本地记录与提示，不构成同 uid 下的授权边界；扩展单次授权只存在于当前进程内存。

## 前提与依赖

- 仅依赖零 runtime 依赖的 `pi-bash-guard`（复用其 `maskQuoted`）与 `pi-plugin-kit`；宿主 `@earendil-works/pi-coding-agent` 为可选 peer（扩展面）。
- 扩展只在 pi 原生项目信任成立（`ctx.isProjectTrusted() === true`）时生效；规则注册表/schema 校验失败时受保护动作 fail-closed。
- `project-rules selftest` 与 `npm test` 不联网，使用临时夹具。

## 排障

- `project-rules` CLI 返回 `77`：无 `.pi/rules/registry.json`、`rules` 为空或无快照 —— 诚实 SKIP（不是 PASS），先 `project-rules snapshot`。
- 校验失败：按 `FAIL [code] path: message` 修注册表或重新计算 `doc.sha256`（准则文档改 1 字节即视为规则变更）。
- 工具调用被要求先读文档：命中 `read_doc` / `read_doc_then_confirm`；必须用 `read` 完整读准则（截断/offset 不算），压缩或重启后需重读。
- 工具调用直接 block：`action:"block"` 规则、无 UI（`pi -p` / `json`）下的 confirm 类规则或规则面写入；确认需人类终端。
- 会话内变成 TAMPERED fail-closed：外部改过注册表/文档；用 `project-rules audit` / `diff` 查漂移与人类确认台账，必要时重新 `snapshot`。

## 诚实边界（不防守的点）

1. 扩展与 agent 同 OS uid、同权限：可改注册表/快照/台账、可读 hub token 自答 confirm、可卸插件、可起不经扩展的子进程/子代理。
   本插件定位是「防误撤 / 防静默撤 / 留痕」，不是防蓄意对抗；真隔离需另 uid / 服务端 / 只读挂载 / 沙箱。
2. bash 正则可被脚本文件、`python -c`、编码、别名等绕过；path matcher 只覆盖 write/edit 工具。
3. 读文档只证明全文进过活跃上下文，不防误解；压缩/重启后读取证据被挤出即自动回到 NEED_READ。
4. 磁盘台账只作跨会话提示与审计，不构成同 uid 下的授权边界；单次授权只存在于当前进程内存。
5. 无 UI（`pi -p` / `json`）时 confirm 类规则与规则面写入直接 block；hub RPC 断连/超时按扩展侧 timeout fail-closed。
