# REPORT — lane L-guard（批次 2026-12-12-npm-selfdesc）

包：`pi-file-write-guard`、`pi-hub-status`。口径：`./POLICY.md` + `PLAN.md` §1/§2。未 commit。

## 1. 改动文件（全部为文档/描述，外加 1 行注释）

| 文件 | 改动 |
|---|---|
| `pi-file-write-guard/README.md` | ① 把「Output surfaces」里两行 env bullet 换成「变量｜默认（默认）｜怎么关」表（`PI_WRITE_GUARD_LOG` / `PI_WRITE_GUARD_DEBUG`，默认=**不落日志**，并说明二者在进程启动时读一次、改后需 `/reload`）；② 新增 `## Troubleshooting（排障：被拦了看哪里）` 段（6 行：write 被拦 / bash 被拦 / 该拦没拦 / 要看 trace / 单条太吵怎么降级 / 整体挡路怎么关）；③ Development 段「72 cases」改为「以 `npm test` 的 `pass` 计数为准」（不写死数字）；④ 截图说明里的「72 条用例」同样去掉写死数字 |
| `pi-file-write-guard/README.zh-CN.md` | ① 第 26 行「`bash_mutation` 默认 `warn`」→「自 0.4.0 起默认 `block`」；② 配置表 `codes` 默认「除 `bash_mutation: "warn"` 外全 block」→「全 block（含 0.4.0 起的 `bash_mutation`）」；③ 新增 `## 环境变量` 中文表（与英文 README 同一套默认值：两个变量默认都是「不设 = 不落日志/不开 stderr」）。**此项为父会话追加授权**：该文件在 npm `files` 里随包发布，原口径与我要写的 description「block by default」直接矛盾（E 判据），故归本 lane 一并对齐 |
| `pi-file-write-guard/package.json` | 只改 `description`：`plus warnings when a shell command mutates a file…` → `every gate blocks by default and each rule can be downgraded to warn or off via codes, plus a tripwire for bash commands…`（去掉「warnings」主打，与 `src/config.ts` 的 `DEFAULT_GUARD_CONFIG`（`mode: "block"`，`codes` 全 `"block"`）一致） |
| `pi-hub-status/README.md` | ① 新增 `## 环境变量` 表（`PI_HUB_HOST` / `PI_HUB_PORT` / `PI_HUB_CONFIG_DIR`，写默认 `127.0.0.1`+`6768`+`~/.config/pi-hub` 与优先级链 env > `listen.json` > 默认，并写明本包无开关注释：只读命令，不想用就卸载）；② :35 的 `Tailscale/反代地址挂住时` → `hub 挂在反代/隧道地址后面、那个地址不回应时` |
| `pi-hub-status/extensions/pi-hub-status.ts` | **只改一行注释**（`probe()` 的文档注释：`Tailscale/反代地址` → `反代/隧道地址`），**无任何逻辑/行为变化**；字符串、导出、事件注册均未动。经父会话批准，目的是让 README 与代码注释对读者说同一件事 |

未动：`allow-undeclared-env.txt`（禁止）、版本号、源码逻辑、其它 lane 的包、`pi-file-write-guard/CHANGELOG.md`。

## 2. 门禁读数（`bash .pi/plans/2026-12-12-npm-selfdesc/gate.sh pi-file-write-guard pi-hub-status`）

改前（基线，rc=1）：

```
FAIL pi-file-write-guard：A=PASS B=FAIL C=FAIL D=PASS
     - B：README 没有「变量｜默认｜关掉方式」表（表头要含「默认」，行首写 `PI_…`）
     - C：没有「已知限制 / 失败看哪里」段
FAIL pi-hub-status：A=PASS B=FAIL C=PASS D=PASS
     - B：README 没有「变量｜默认｜关掉方式」表（表头要含「默认」，行首写 `PI_…`）
== 合计：PASS=0 FAIL=2 SKIP=0
```

改后（rc=0）：

```
PASS pi-file-write-guard：A=PASS B=PASS C=PASS D=PASS
PASS pi-hub-status：A=PASS B=PASS C=PASS D=PASS
== 合计：PASS=2 FAIL=0 SKIP=0
```

## 3. 测试读数（文档改动未碰行为）

```
$ cd pi-file-write-guard && npm test        # node --test 'test/*.test.ts'
ℹ tests 78  ℹ pass 78  ℹ fail 0
$ cd pi-file-write-guard && npm run typecheck   # tsc --noEmit
(无输出，rc=0)

$ cd pi-hub-status && npm run validate      # npm test && import smoke
ℹ tests 15  ℹ pass 15  ℹ fail 0
import smoke ok
```

用例数 **78 / 15 由实测得出**（不是从旧文档抄的）。顺带发现并修正：英文 README 原写「72 cases」，实测为 78，已改为不写死数字。
另一条读数：门禁文档里的 `node --test test/`（目录形式）在本机 Node v24.22.0 下会 `MODULE_NOT_FOUND`（把目录当模块入口），**与本次改动无关**（纯文档改动不可能影响模块解析）；包自带脚本 `npm test` = `node --test 'test/*.test.ts'` 才是有效读数。

## 4. E 判据人工结论

- `pi-file-write-guard`：**已一致**。`package.json` description「every gate blocks by default…downgraded to warn or off via codes」 ≡ README「`bash_mutation` 自 0.4.0 起默认 `block`」+ `codes` 默认全 block ≡ `src/config.ts` 的 `DEFAULT_GUARD_CONFIG`（`mode: "block"`，`codes` 四个键全 `"block"`）≡ `README.zh-CN.md` 同一口径。本包**无工具注册面**（`grep promptGuidelines|registerTool` 无命中），E 的「工具 promptGuidelines」一项为 N/A。
- `pi-hub-status`：description（`env > listen.json > default`、只读、无状态）与新 env 表、`src/status.ts` 的 `DEFAULT_HOST/DEFAULT_PORT` 一致；无 promptGuidelines（N/A）。

## 5. 残余 / 已知

- `pi-hub-status/README.md:17` 的 `systemctl --user status pi-hub` 是**hub 自身**的运维示例（非本包前提），D 门禁 0 命中，按原样保留（与 AUDIT 判定一致）。
- 守卫 README 正文是英文，为不扩大改动面，新增段用英文正文 + 中文段名/表头（`Troubleshooting（排障…）`、`Default（默认）`），以满足门禁的关键词与表头要求，同时保持与原 README 语种一致。
- 未做（不在本 lane 范围）：`pi-file-write-guard/CHANGELOG.md` 未动，本次仅为文档口径对齐，父会话提交时按 `docs(<包>): …` 处理即可。
