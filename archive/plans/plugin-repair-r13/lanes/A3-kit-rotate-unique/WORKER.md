# A3 kit-rotate-unique — WORKER 回报

## 改的文件（14 个，均为 A3 面；三处消费方 test 见「偏离」）

- kit：`pi-plugin-kit/index.mjs`（`rotateLogUnique(file,maxBytes?,keepMs?,now?)` + `expandHome(p,env?)`，`agentDir`/`expandHome` 共用私有 `homeDir()`；另按 steer 改 `BOOT_ENV` 注释）、`test/kit.test.mjs`、`README.md`、`CHANGELOG.md`、`package.json`（0.4.0→**0.5.0**）
- pi-auto：`src/kit/paths.ts`（`audit()` 改 `rotateLogUnique(file, AUDIT_MAX_BYTES)`；`home` 改 `expandHome("~")`，`node:os` import 移除）、`package.json`（3.2.0→**3.2.1**，repin 0.5.0）
- pi-reload-queue：`extensions/pi-reload-queue.ts:52` 改 `rotateLogUnique(file)` + 注释写明「为什么不是单代」、`package.json`（0.1.4→**0.1.5**，repin 0.5.0）
- pi-agent-handoff：`extensions/pi-subagents-support.ts`（`agentDirFromEnv` 走 `expandHome`/`agentDir`，`configured === "~"` 仍指家目录本身；`~/x` 保持原样 = 行为不变）、`package.json`（0.10.0→**0.10.1**，repin 0.5.0）

## 判据命令读数（终态）

| 命令 | 读数 |
|---|---|
| `npm test -w pi-plugin-kit` | tests **35 → 41**（+6：rotateLogUnique 5 条、expandHome 1 条），pass 41 fail 0 |
| `npm test -w pi-auto-unattended` | tests 140，pass **140** fail 0（原 140：旧 `.1` 断言改成唯一名口径，未加条数） |
| `npm test -w pi-reload-queue` | tests **18 → 19**，pass 19 fail 0（+1 行为级） |
| `npm test -w pi-agent-handoff` | tests 122，pass **121** fail 0 skip 1（断言加进既有 `agentDirFromEnv` 用例） |
| `npx tsc --noEmit -p tsconfig.json` | 0 error |
| `bash .pi/plans/plugin-repair-r13/gate.sh --lane A` | `PASS A3 静态 rc=0 A3 rotateLogUnique + expandHome single source`；`SUMMARY pass=3 skip=0 fail=0` |

## 阴性控制（实测，之后全部恢复并复跑全绿）

1. 把 kit 的 `rotateLogUnique` 换回单代覆盖实现（`rename(file, file+".1")`，无唯一名/无 prune）：
   kit **4 红**（未超阈值/清 `.1`+保别人 `.<otherpid>`/保留期 prune/rename 搬不动）、
   `pi-auto` **1 红**（`audit.log 超 2 MiB 就轮转成 audit.log.<pid>`）、
   `pi-reload-queue` **1 红**（`审计轮转用唯一名…`）。
2. 把 `agentDirFromEnv` 换回手抄 `os.homedir()`：`pi-agent-handoff` **1 红**（`agentDirFromEnv honours …`）。
3. 恢复后：41 / 140 / 19 / 122 全绿，tsc 0 error，gate A3 PASS。

## 偏离与遗留（请 reviewer / L0 定夺）

- **必要偏离**：A3 lane 的文件清单没列消费方 test，但 pi-auto 的既有用例硬断言 `audit.log.1`（行为按本 lane 改必红），
  且 LANE「消费方至少各 1 条行为级」也要求改 test ⇒ 动了 `pi-auto/test/pi-auto.test.mjs`（改旧断言）、
  `pi-reload-queue/test/pi-reload-queue.test.mjs`（+1 条）、`pi-agent-handoff/test/support.test.mjs`（+3 断言）。三者都在本包内、纯测试。
- 未动 `registry.tsv`（用例数 35→41、18→19、handoff 122 不变，待 L0 收口）、未动 `package-lock.json`、未跑 `npm install`、未 commit。
- 消费方 CHANGELOG 不在本 lane 授权清单内 ⇒ **pi-auto / pi-reload-queue / pi-agent-handoff 的 CHANGELOG 未记**，
  发版前需 L0 或后续 lane 补一条（3.2.1 / 0.1.5 / 0.10.1）。
- `pi-mailbox` 保留自己那份 `rotateLog`（契约出口零 kit 依赖，PLAN §1 A4 改判不做）；kit 与 mailbox 两处口径今后要一起改（已在两边注释写明）。
- `state/auto/audit.log` 与 `state/reload-queue/audit.log` 里历史 `<file>.1` 会被下一次轮转顺手清掉（设计如此：`tx` 语义），无数据迁移动作。
