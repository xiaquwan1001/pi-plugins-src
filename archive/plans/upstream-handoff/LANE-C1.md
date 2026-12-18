# LANE-C1：中英双语介绍审计（只读，未修改任何包内文件）

## 双语介绍现状

取数：`curl -s https://registry.npmjs.org/<pkg>` 的 `description` / `readme`（前 60 行）/ `keywords`，2026-12-08T09:51Z 实测；第二语言文件为对应本地目录 `ls` + `find -maxdepth 2 -iname '*readme*'` 实测。

| 包 | description 语言 | 首屏英文段 | 第二语言文件 | keywords(pi) | 缺口(一句话) |
|---|---|---|---|---|---|
| `mcp-stdio-server` | 英(单语) | 否（README 40 行全中文，无 `# English`） | 无（仅 README.md） | `pi` ✓ / `pi-package` ✗ | 补 `## English` 节 + description 补中文；升为 pi-package |
| `pi-agent-handoff` | 英(单语) | 是（README 149 行全英文，首屏即英文） | 无 | `pi-package` ✓ | description 缺中文，中文用户在 npm 首屏无入口 |
| `pi-auto-unattended` | 英(单语) | 否（141 行全中文） | 无（docs/*.md 亦中文） | `pi-package` ✓ | 需 README.en.md 全文 + description 补中文 |
| `pi-context-readout` | 英(单语) | 否（86 行全中文） | 无 | `pi-package` ✓ | 加英文节 + description 补中文；本地 description 已改未发 |
| `pi-fabric-resume` | 英(单语) | 是（90 行全英文） | 无 | `pi-package` ✓ | description 缺中文，其余已够 |
| `pi-file-write-guard` | 英(单语) | 否（registry readme 97 行全中文） | **本地有 README.zh-CN.md**（158 行英文 README.md + 100 行中文，均未发） | `pi-package` ✓ | 双语文件本地已就绪，只差重新发版 |
| `pi-hub-server` | 英(单语) | 否（772 行全中文，docs/*.md 亦中文） | 无 | `pi` ✓ / `pi-package` ✗ | 需 README.en.md + 补 pi-package；本地 0.17.5 未发 |
| `pi-mailbox` | 英(单语) | 否（135 行全中文） | 无（contract.md 中文） | `pi`+`pi-package` ✓ | 需 README.en.md 全文 + description 补中文 |
| `pi-model-speed` | 英(单语) | 是（274 行全英文） | 无 | `pi-package` ✓ | description 与 README 都缺中文面 |
| `pi-plugin-kit` | 英(单语) | 否（README 仅 11 行全中文） | 无 | `pi-package` ✓ | 最短 README，补一段 `## English` 成本最低 |
| `pi-session-integrity` | 英(单语) | 否（215 行全中文） | 无 | `pi`+`pi-package` ✓ | 需 README.en.md 全文 + description 补中文 |
| `pi-sessions-index` RETIRED | 英(单语) | 否（54 行全中文） | 无 | ✗（仅 `pi-coding-agent`，无 pi/pi-package） | 已退役，只建议补 `pi`/`pi-package` |
| `pi-undo-stack` | 英(单语) | 否（60 行全中文） | 无 | `pi-package` ✓ | 加英文节 + description 补中文；本地 0.1.4 未发 |
| `pi-web-search-local` | 英(单语) | 是（324 行全英文） | 无 | ✗ **keywords 字段为空** | 补 keywords（pi/pi-package）+ 中文 description/中文节 |
| `pi-wechat-assistant-plus` | **中(单语)** | 否（68 行全中文） | 无 | `pi` ✓ / `pi-package` ✗ | 唯一全中文包：description 需英文、补英文节与 pi-package |
| `pi-wechat-gateway` | 英(单语) | 否（280 行全中文） | 无 | `pi` ✓ / `pi-package` ✗ | 需 README.en.md + description 补中文 + 补 pi-package |

**本地与 registry 不一致（本地改了没发）**

- `pi-file-write-guard` 0.3.4：本地 README.md 已重写为英文 158 行并新增 README.zh-CN.md 100 行；registry 上仍是中文单文件。两份文件之间**没有互链**（`grep README.zh-CN\|English` 无命中）。
- `pi-hub-server`：本地 0.17.5 vs registry 0.12.0（跨 5 个小版本）。
- `pi-undo-stack`：本地 0.1.4 vs registry 0.1.3。
- `pi-context-readout`：版本同为 0.1.4，但本地 description 已改为「footer threshold marker，measurement only, no injected notices」，registry 仍是「auto-injected notices at 40/60/80%」。
- `pi-web-search-local`：本地 package.json 与 registry 一致都没有 `keywords` 字段（确认不是发布丢失）。

## 缺口汇总

**总体：16/16 全部未达标 —— 没有一个包的 description 是中英并列，也没有一个包在 README 里有英文/中文第二语段或第二语言文件（`pi-file-write-guard` 文件已在本地、尚未发布）。**

- **A 只补 description 双语（README 已单语覆盖，缺的只是 npm 搜索/首屏那一行）**：`pi-agent-handoff`、`pi-fabric-resume`、`pi-model-speed`、`pi-web-search-local`（后者另需补 keywords）
- **B 加 README 英文节（README 短，一段 `## English` 够）**：`pi-plugin-kit`（11 行）、`mcp-stdio-server`（40 行）、`pi-sessions-index`（54 行，RETIRED）、`pi-undo-stack`（60 行）、`pi-wechat-assistant-plus`（68 行，且 description 也要双语）、`pi-context-readout`（86 行）
- **C 需要完整 README.en.md（中文 README 长、面向终端用户）**：`pi-file-write-guard`（**文件已有，只差发版**）、`pi-mailbox`（135 行）、`pi-auto-unattended`（141 行）、`pi-session-integrity`（215 行）、`pi-wechat-gateway`（280 行）、`pi-hub-server`（772 行）
- **D 已达标**：无（0 个）。首个达标候选是 `pi-file-write-guard`：发一版即可进 D。

**可复制改法示例（仅报告，不落地）**

1. description 中英并列（一行内，`|` 或 ` · ` 分隔，中文在前；npm 首屏约 200 字符内可见）：

```json
{
  "description": "给 pi 内置 write/edit 加读态闸：写前必读、改动检测、截断写回拦截。 | Read-before-write, staleness and truncation-write-back protection for pi's built-in write/edit tools."
}
```

2. README 英文节骨架（放在中文 README 末尾，锚点 `## English`，便于外链 `README.md#english`）：

```markdown
## English

[中文说明](README.md) · **English** (this section)

**pi-file-write-guard** stops pi's agent from writing back a file it only half-saw.

- `truncated_write` — new content is a strict prefix of the existing file → blocked.
- `not_read` — file never read this session and the write keeps < `keepRatio` of it → blocked.
- `modified_since_read` — mtime moved past the read watermark and the hash changed → blocked.

Install: `pi install npm:pi-file-write-guard` · Full reference: [README.en.md](README.en.md) · License: MIT
```

3. 独立 `README.en.md` + 首行语言互链（长 README 用这套，两份文件第一行都要有切换链接）：

```markdown
<!-- README.md 首行 --> [English](README.en.md) | **中文**
<!-- README.en.md 首行 --> **English** | [中文](README.md)
```

4. 发布自检（防「本地改了没发」）：`npm pack --dry-run | grep -E 'README'` 确认 `README.en.md`/`README.zh-CN.md` 进了 tarball，再对 registry 复核 `curl -s https://registry.npmjs.org/<pkg> | python3 -c "import json,sys;d=json.load(sys.stdin);print(d['readme'][:200])"`。

## 口径说明

- 在售包 = **16**：`curl -s "https://registry.npmjs.org/-/v1/search?text=maintainer:xuqianhui&size=100"` 于 2026-12-08T09:49Z 实测 `total=16`，与本表 16 行一一对应（任务书原文写 18，已与主管核实为笔误，不增占位行）。
- `pi-nightly`：`time.unpublished = 2026-12-08T09:40:40Z`，0.0.0-stage 与 0.1.0 全部下线，registry 无 readme/description/keywords，**不在售，不参与评级**。
- `pi-fabric-agent-echo` / `pi-fabric-hardening`：registry 仅剩墓碑文档（HTTP 200 但 `versions` 为空、无 maintainers、无 description，modified 2026-12-08T09:32/09:33Z），即已全部 unpublish，**不参与评级**。
- `pi-reload-queue`：本地 `/home/xuqianhui/pi-plugins/pi-reload-queue`（0.1.0）有源码，registry 404（未发布），**不参与评级**。
- 本次审计全程只读：未修改任何包内文件，未执行 `npm publish/deprecate/unpublish`。
