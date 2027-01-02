---
name: pi-plugins-catalog
description: 本机 pi 插件生态（pi-plugins 家族）的全貌入口：谁该装、谁只是依赖、缺了哪个、如何按需安装。触发场景：用户问「我们有哪些 pi 插件/装全了吗/还差哪个/怎么把这个生态搬到别的机器」。
---

# pi-plugins 生态入口

一句话：这个包本身不实现功能，只负责让「只装了部分包」的人看见**全貌**——
`pi-ecosystem list | status | doctor | add`，会话内则是 `/ecosystem`。
版本号、装了哪些、还缺哪些**不写在这里**（会漂），一律现查。

## 入口

| 想干什么 | 命令 |
|---|---|
| 看全部包（tier / 装没装 / 一句话；版本用 `pi list`） | `pi-ecosystem list` |
| 只看本机装了什么、还缺什么 | `pi-ecosystem status`（= 会话内 `/ecosystem`） |
| 预览两层都没声明的核心插件 | `pi-ecosystem add`；核对后用原生 `pi install npm:<包名>`，项目安装加 `--local` |
| 按需选装 | `pi-ecosystem add <完整 npm 包名>`；预览选装用 `add --tier optional`，两层一起看用 `add --all` |
| 体检：路径失效 / 依赖不在 | `pi-ecosystem doctor`（有 fail 时 exit 1） |
| 给脚本用 | `pi-ecosystem json` |

## 目录分层

- **core**：会话协作与安全保护。
- **optional**：个人快捷操作、诊断工具、项目或外部服务集成，不装不影响核心流程。
- **lib**：依赖库（如 `pi-plugin-kit`、`pi-auto-core`、`pi-bash-guard` 等），npm 会随消费包带下来，**不要手装**
  （手装会造出第二份副本，触发双载）。
- **entry** 是目录入口，**retired** 是兼容记录；退役项不补装，仍声明时 doctor 会提示。
- 已拆出的仓（wechat-gateway-cli / mcp-stdio-server / web-search-core / pi-hub-client / 废弃的 pi-hub-status）不在本 catalog。

具体成员与 tier 以 `pi-ecosystem list` / `catalog.json` 现查为准，本文不写死清单。

## 判据（踩过的坑）

- **元包（只声明 dependencies）不成立**：pi 会装依赖，但**不会加载依赖包自己的 extensions/skills**；
  用 `pi.extensions` 指 `./node_modules/pi-mailbox/index.ts` 这类依赖内部路径 能加载，但和单独安装同包同时存在时**双载**
  （命令注册两次、状态根两份）。所以本包只做目录。
- 已装但行为不对 ⇒ 先 `pi-ecosystem doctor`，再看 `pi list`（真源是 `settings.json` 的 `packages`）。
- `status` 说缺、但 `pi list` 里明明有 ⇒ 源写法不同（git/本地路径），本工具的比对按**包名**，
  不以 Git 仓名或文件夹名猜包身份。本地只认 `package.json` 的 `name`；同名不同路径要检查是否重复加载。

## 边界

- 0.5 起全部只读，`--run` 已移除。`--cwd` 和 `--agent-dir` 只影响读取，确认作用域和版本后再另行安装。不要把输出直接交给 shell。
- 不代替各包文档：每包的能力、env、退出码以该包 README 为准，本 skill 只解决「有哪些、装哪个」。
