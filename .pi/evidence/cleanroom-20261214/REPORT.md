# 干净容器反向检查报告（别人的机器视角）

日期：2026-12-14 · 脚本：`scripts/cleanroom/check-clean-install.sh` · 明细：`.pi/evidence/cleanroom-20261214/logs/*.log`、`results.tsv`

## 数字结论

**14/14 PASS，0 FAIL**（`bash scripts/cleanroom/check-clean-install.sh` 退出码 0，整批约 50 秒）。

- 环境：podman 5.7.0 → `docker.io/library/node:22-bookworm-slim`（容器内 node v22.24.0 / npm 10.9.9，满足包 `engines: >=22.19.0`）
- 容器内现装宿主包：`npm i -g @earendil-works/pi-coding-agent@1.10.0`（走 registry，**不挂**宿主 `~/.pi/agent/install`）
- 网络：`--network host` + `http_proxy/https_proxy=http://127.0.0.1:7890` + `no_proxy=localhost,127.0.0.1`
- 14 个包都是 registry 上的当前版本，`npm i` 与 pi 的 `npm:<pkg>@<ver>` 安装（`--legacy-peer-deps --no-audit --no-fund`）双双成功。

## 判据（四条，全部为硬判据）

1. `npm i <pkg>@<ver> --legacy-peer-deps` 成功（与 pi 安装参数一致）
2. 真 `DefaultResourceLoader` 加载：`getExtensions().errors` 为空 **且** `extensions > 0`；skills-only 包以 `getSkills().skills > 0` 计；非插件库以「可 `import`」代替
3. pi 落盘副本（`agentDir/npm/node_modules/<pkg>`）里 package.json 的每个 `dependencies` 都能解析（exports → package.json → 最近 `node_modules` 目录三级判定，理由见发现 3）
4. `bin` 指向的文件存在 + 带执行位 + `node_modules/.bin/<name>` 软链可执行

判据 2 的替代白名单（脚本内写死）：`pi-plugin-kit`、`mcp-stdio-server` = `library`；`pi-wechat-gateway` = `skills`（它只有 `pi.skills`，没有 `pi.extensions`）。

## 逐包结果

| 包 | 版本 | 种类 | ①装 | ②加载 | ③依赖 | ④bin | 结果 | 加载后观测 |
|---|---|---|---|---|---|---|---|---|
| pi-agent-handoff | 0.11.0 | plugin | ok | ok | ok | n/a | PASS | ext=1 skills=1，tools=`session_handoff`，cmd=`handoff-new` |
| pi-auto-unattended | 3.4.1 | plugin | ok | ok | ok | n/a | PASS | ext=1，tools=`auto_timer,auto_bg,auto_switch`，cmd=`timer,auto` |
| pi-context-readout | 0.1.8 | plugin | ok | ok | ok | n/a | PASS | ext=1，tools=`context_usage`，cmd=`context` |
| pi-file-write-guard | 0.4.4 | plugin | ok | ok | ok | n/a | PASS | ext=1，tools/commands 均为空（hook 型扩展） |
| pi-hub-status | 0.1.1 | plugin | ok | ok | ok | n/a | PASS | ext=1 skills=1，cmd=`hub` |
| pi-mailbox | 0.10.5 | plugin | ok | ok | ok | ok | PASS | ext=1，cmd=`mailbox`；bin `mailbox-send` |
| pi-plugin-kit | 0.6.1 | library | ok | ok | ok | n/a | PASS | `import` 成功，exports=22 |
| pi-reload-queue | 0.1.7 | plugin | ok | ok | ok | n/a | PASS | ext=1，tools=`reload_runtime`，cmd=`reload-later,rl` |
| pi-session-integrity | 0.6.1 | plugin | ok | ok | ok | ok | PASS | ext=1，cmd 12 个（`session-integrity*`/`session-guard*`）；bin `pi-session-integrity` |
| pi-session-spawn | 0.1.3 | plugin | ok | ok | ok | ok | PASS | ext=1，tools=`spawn_peer_session`，cmd=`spawn`；bin `pi-session-spawn` |
| pi-undo-stack | 0.1.6 | plugin | ok | ok | ok | n/a | PASS | ext=1，cmd=`undo` |
| pi-wechat-gateway | 0.8.7 | skills | ok | ok | ok | ok | PASS | ext=0 **skills=1**（本包无 `pi.extensions`）；bin `pi-wechat-gateway` |
| pi-web-search-local | 0.3.7 | plugin | ok | ok | ok | ok | PASS | ext=1，tools=`web_search,web_fetch,web_providers`，cmd=`websearch`；bin `websearch` + `pi-web-search-mcp` |
| mcp-stdio-server | 0.2.3 | library | ok | ok | ok | n/a | PASS | `import` 成功，exports=3 |

阴性控制（证明判据会红，不是永远绿）：把 `VER` 改成不存在的 `9.9.9` 直接跑容器内 `/pkgcheck.sh`，实测 `CRIT1 fail … ETARGET`、`CRIT2 fail … Cannot find package`、`CRIT3 fail pi 落盘缺 …` 三行齐现。

## 真实发现

### A. 别人机器真会踩到的（值得写进 README / 巡检脚本）

1. **`typebox` 必须是 peer，不能是 dependency。** pi 的 `dist/core/resource-loader.js` 有 `HOST_PROVIDED_EXTENSION_PACKAGES`，其中含 `typebox`；`pi-agent-handoff@0.11.0` 和 `pi-session-spawn@0.1.3` 的扩展源码第一行就 `import { Type } from "typebox"`，在容器里 pi 只装了宿主包（`--legacy-peer-deps` 不落 peer）仍然加载成功，靠的就是宿主解析。反过来说：别人机器上只要 pi 版本够，peer 不落盘不是问题；但如果哪天把 typebox 搬进 `dependencies`，插件会自带一份 typebox 类型/实例，和宿主那份不一定同源。
2. **pi 的 npm 源安装失败只进 `warnings`，不进 `errors`。** 阴性控制里 settings.json 写 `npm:mcp-stdio-server@9.9.9`，`getExtensions().errors` 依旧是 `[]`，失败信息出现在 `warnings[0].warning`（`failed to install …`）。所以「加载成功」的判据必须是 **errors 空 + extensions>0** 两条一起看；只看 errors 会把装不上的包判成绿的。
3. **`pi-wechat-gateway` 只有 `pi.skills`、没有 `pi.extensions`**（ext=0 / skills=1）。别人机器的巡检脚本若只数 extensions，会把它误报成「没装上」。同理 `pi-file-write-guard` 是 hook 型扩展，tools/commands 都为空，只数 tool 数也会误报。
4. **`@tencent-weixin/openclaw-weixin@2.4.10`（wechat-gateway 的依赖）没有 `main`/`exports`**：`require.resolve('@tencent-weixin/openclaw-weixin')` 直接 `Cannot find module`，`import.meta.resolve` 报 `ERR_MODULE_NOT_FOUND … index.js`；只有 `…/dist/**` 深引能解析（`pi-wechat-gateway` 源码本来就是深引 `dist/`）。所以对依赖齐全性的判定不能照抄 `require.resolve(<pkg>)`，本脚本用「exports → `package.json` → 最近 `node_modules` 目录」三级判定。这是上游打包方式，不是我们的包的问题，但任何「依赖能否 resolve」的巡检都会在它身上误报。

### B. 只是容器/本次实验的限制（不代表别人机器会挂）

1. 没跑通真正的交互会话：只验证了**装载**（资源加载器 → 扩展工厂注册 tool/command），没跑 `/mailbox`、`websearch` 等实际命令；`pi-auto-unattended` 的 `/proc` 探活、单实例锁、`pi-hub-status` 的 hub 发现这些**运行期**行为，容器里既无宿主状态也无同机其他 pi 进程，没有覆盖。
2. bin 只验证「文件在 + 有执行位 + `.bin` 软链可执行」，**没有实跑**：`pi-session-spawn`/`mailbox-send` 之类实跑会真的去起会话或写状态，脚本里不碰。
3. 网络依赖宿主代理：容器必须 `--network host` + `http(s)_proxy`，否则脚本以退出码 2 报「容器内 npm registry 不可达」，这不是包的问题。
4. 容器里没有 systemd/时区/`~/.pi` 历史状态，宿主上的旧缓存、旧 `settings.json`、旧 `pi` 版本混装场景都没有复现；`pi` 版本固定 1.10.0。
5. npm 只有一条无关告警：`node-domexception@1.0.0 deprecated`（来自 pi 自己的依赖链），我们的 14 个包没有产生任何 `npm warn`。

## 复跑方式

```bash
# 全量（约 50s，含容器内装 pi）
bash scripts/cleanroom/check-clean-install.sh

# 只查指定的几个包
bash scripts/cleanroom/check-clean-install.sh pi-mailbox pi-plugin-kit

# 排障：保留容器看现场
KEEP_CLEANROOM=1 bash scripts/cleanroom/check-clean-install.sh pi-web-search-local
```

退出码：`0` 全 PASS / `1` 有 FAIL / `2` 环境不成立（缺 podman、容器网络不通、宿主包装不上）。脚本每次先 `podman rm -f pi-cleanroom` 再起新容器，可重复跑；每个包在容器内独立目录 `/work/<pkg>` 里跑，单包 `timeout -k 10 180` 兜底。
