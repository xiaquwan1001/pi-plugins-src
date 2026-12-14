# REPORT — 包的自包含性 / 可移植性 / 零配置 / 幂等发布 审计（2026-12-14）

判据入口：`scripts/check-portability.mjs`（P1-P6，接进 `tools/verify.sh` 第 11 腿）
阴性控制：`scripts/check-portability-selftest.sh`（好样本绿 + 5 类坏值各自红在对应判据）
运行时证据：`scripts/cleanroom/check-clean-install.sh`（干净容器，root 与 uid 1000 两种身份）

## 0. 一页数字

| 项 | 读数 | 命令 |
|---|---|---|
| P1-P5 静态/可复现/零配置 | **15/15 PASS**，0 FAIL | `node scripts/check-portability.mjs` |
| 阴性控制（判据有判别力） | **6/6**：好样本绿；未声明 import→P2、入口不在 tarball→P1、宿主包进 dependencies→P2、bin 启动即崩→P5、相对 import 逃出包根→P3 | `bash scripts/check-portability-selftest.sh` |
| 幂等打包 | 15 个包**两次 `npm pack` sha256 全相同**（逐包对不同即 FAIL，本批无） | 同上（P4 内建） |
| 零配置启动 | 每个带 `bin` 的包在 `env -i`（只有 `HOME=<临时目录>` + `PATH`）下 `--help` 不崩 | 同上（P5 内建） |
| 干净机装载 | 15/15 PASS（root）；非 root uid 1000 + `HOME=/tmp/u` + 家目录 prefix 3/3 PASS | `CLEANROOM_UID=1000 CLEANROOM_WORKDIR=/tmp/work bash scripts/cleanroom/check-clean-install.sh pi-mailbox pi-wechat-gateway pi-plugins-ecosystem` |
| 仓级门 | 11 腿全绿，14 秒 | `bash tools/verify.sh` |
| 平台 caveat | 7 条，全部是有降级说明的 Linux 专有读取（见 §4） | 同上（P6 只报不判） |

## 1. 五个轴 → 落到哪条判据

| 轴（用户口径） | 本仓怎么判 | 现状 |
|---|---|---|
| **自包含**（不依赖外部本机环境） | P1 清单入口都在 tarball + P2 裸 import 都有声明（`dependencies`/`peerDependencies`/`optionalDependencies`）+ P3 相对 import 不逃出包根 | 15/15 PASS。曾经的盲区：注释与文案里的 `import "…"` 会被正则判成依赖（见 §3），已换词法前端 |
| **可移植**（任意机器/任意用户） | cleanroom：容器内从 registry 现装、真 `DefaultResourceLoader` 加载；**uid 1000 + `HOME=/tmp/u` + 家目录 npm prefix** 再跑一遍 | 15/15（root）、3/3（非 root 抽样）。**没有**在 macOS/Windows 真机跑过（见 §5） |
| **环境无关**（不硬编码作者路径） | 发布面扫描（既有 `prepublish-scan.mjs`，`block=0`）+ P3（不许借 `../` 拿仓内兄弟目录）+ P4（tarball 不含绝对路径/`..`） | `block=0 advisory=129`（advisory 全是 `~/.pi/agent` 这类通用布局）；包内无 `/home/<user>`、`/Users/<user>` |
| **零配置** | P5：每个 `bin` 在 `env -i` 下启动；扩展面由 cleanroom 的「装完即加载」证明（不需要写任何配置） | 带 bin 的 6 个包全过；15 个包在干净 agent dir 下都 `errors=[]` |
| **幂等发布** | P4：同一份工作树 `npm pack` 两次 sha256 必须一致；tarball 不许含 `node_modules/`、越界路径 | 15/15 两次打包逐字节相同（npm 会把 mtime 归一，故这是「可复现」而不是「碰巧同大小」） |

## 2. 逐包读数（`check-portability --json`）

| 包 | 版本 | tarball 文件 | shipped 代码 | tarball 字节 | bin 检查 | caveat |
|---|---|---|---|---|---|---|
| pi-agent-handoff | 0.11.0 | 18 | 13 | 71774 | — | 0 |
| pi-context-readout | 0.1.8 | 6 | 1 | 64986 | — | 0 |
| pi-file-write-guard | 0.4.4 | 14 | 9 | 39363 | — | 1（`process.platform`，有 win32 分支且平台可注入） |
| pi-session-integrity | 0.6.1 | 16 | 12 | 59376 | 1 | 1（`/proc`，读不到诚实返回空） |
| pi-mailbox | 0.10.5 | 24 | 17 | 116692 | 1 | 1（`/proc` 只在类型声明注释里） |
| pi-auto-unattended | 3.4.1 | 32 | 26 | 127434 | — | 3（`/proc` → kit 的 `killProbe` 降级） |
| pi-undo-stack | 0.1.6 | 6 | 2 | 9671 | — | 0 |
| pi-web-search-local | 0.3.7 | 15 | 10 | 100097 | 2 | 0 |
| pi-wechat-gateway | 0.8.7 | 27 | 20 | 126564 | 1 | 0 |
| pi-reload-queue | 0.1.7 | 8 | 3 | 15850 | — | 0 |
| pi-plugin-kit | 0.6.1 | 5 | 1 | 20732 | — | 1（`/proc` + 无 `/proc` 时的 `kill(pid,0)` 降级） |
| pi-hub-status | 0.1.1 | 7 | 2 | 8048 | — | 0 |
| pi-session-spawn | 0.1.3 | 12 | 8 | 34737 | 1 | 0 |
| mcp-stdio-server | 0.2.3 | 5 | 1 | 8694 | — | 0 |
| pi-plugins-ecosystem | 0.1.1 | 11 | 5 | 14322 | 1 | 0 |

## 3. 造这条门时抓到的东西（判据自身的坑）

1. **正则扫 import 会把「文本」当依赖**：注释里的 `import('./src/main.ts')`（wechat）、报错文案模板串里的
   `import "pi-mailbox/addressing"`（mailbox）都被判成未声明依赖。最终改用 TypeScript 的
   `ts.preProcessFile()`（词法前端，自动跳过注释/字符串）；没有 typescript 时退回正则并在 SUMMARY 里标
   `import-scan=regex-fallback`，不静默。
2. **副作用 import 是真盲区**：`import "x"` 没有 `from`，最初的正则漏了它 —— 是阴性控制（P3 逃出包根那条）
   逼出来的，不是靠读代码发现的。
3. **P5 的「不崩」不能只看退出码**：`throw new TypeError` 的脚本退出码 1，与「未知参数 exit 1」同码，
   所以判据是「输出里有没有 `Cannot find module`/`ReferenceError`/`TypeError`/`Uncaught`」+ 退出码 ≤2 两条一起看。
4. **P4 必须打两次真包**：`--dry-run` 的文件表证明不了「可复现」，只有 tarball 的 sha256 能。

## 4. 平台 caveat（只报不判，判据是人/用例）

| 位置 | 内容 | 降级结论 |
|---|---|---|
| `pi-plugin-kit/index.mjs` | `procStart`/`pidAlive` 读 `/proc/<pid>/stat` | 无 `/proc` 时 `pidAlive` 退回 `kill(pid,0)`（`EPERM`/`EACCES` 也算活），**证明不了 starttime** ⇒ 给了 `start` 也按活处理（宁可不接管，不误杀） |
| `pi-session-integrity/src/proc.mjs` | `openWriters` 扫 `/proc/<pid>/fd` | `readdirSync("/proc")` 失败即返回空数组（注释写明「诚实返回空，不假装检测过」）；写 fd 检测在非 Linux 上等于关闭，不误报 |
| `pi-auto-unattended/src/kit/state.ts` 等 | 用 kit 的 `procStart` 判 pid 复用 | 同上（无 starttime ⇒ 退化为「只看 pid 存在」） |
| `pi-file-write-guard/src/readstate.ts` | `process.platform === "win32"` 决定大小写归一 | 平台是**参数**（可注入），win32 分支存在 |

## 5. 已知边界（别把这些当已验证）

1. **没有 macOS/Windows 真机跑过**：只有 Linux 容器。P6 只报 caveat，跨平台行为要靠真机或用例，不靠这条门。
2. **P5 只覆盖 `bin`**：扩展面的零配置靠 cleanroom 的「装载成功」间接证明，运行期（交互命令、心跳、锁）没验。
3. **P1 不验 glob**：`pi` manifest 里的 glob 条目只检查「有没有文件命中」，不逐条断言每个文件都该在。
4. **P4 的可复现只在同一台机器同一 Node/npm 版本下成立**：跨 npm 版本（打包器会改条目顺序/权限位）未验证。

## 6. 顺带

- `scripts/cleanroom/check-clean-install.sh` 新增 `CLEANROOM_UID`/`CLEANROOM_WORKDIR`/`CLEANROOM_PREFIX`，
  用来跑「普通用户 + 非作者家目录」这一档；默认仍是 root + `/work`（不改既有读数）。
- 代理不再写死回环端口（上一批已改），所以这条门在别人机器上也能直接跑。
