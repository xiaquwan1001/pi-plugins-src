# l4 — pi-file-write-guard 三处边界（REPORT §2.4/2.5/2.6）

**§2.4 config 热重载**：`src/config.ts` 新增 `configPaths`/`configFingerprint`/`ConfigCache`（时钟与 mtime 可注入）。`get(cwd)` 距上次检查 ≥1000ms（`CONFIG_RELOAD_MIN_INTERVAL_MS`）且任一配置文件 mtime 变了才重新 `loadConfig`；`session_start`/`tree`/`compact` 走 `invalidate()` 立即重读；extension 的 `configOf` 改用它。
**§2.5 路径键**：`normalizeKey` 存在时先 `realpathSync` 归一（失败退回原样），仍保留 win32 小写化；软链 / `./` / 大小写不敏感 FS 上的同一文件共用一个键。bash 的 attempt id 改用 `hashText(command)`（命令不是路径）。
**§2.6 重定向**：`detectBashMutation(command, {cwd, tmpDirs, exists})`：目标在 `os.tmpdir()`/`$TMPDIR` 下、或目标不存在（新建文件）→ 不算 mutation；非临时目录里的既有文件照旧检出（fail-open 方向与 `not_read` 一致）。
**用例**：config 3 条（mtime 变+窗口过⇒重载 / 窗口内不重载 / 仅全局文件变）、readstate 1 条（软链同键+两条阴性）、bashgate 10 条（临时目录、新文件、既有文件阴性）、guard e2e 3 条（不 `/reload` 生效、软链别名、bash 放行）。
改坏实测（逐条还原后重跑）：去 realpath ⇒ 2 红；去 mtime 判据 ⇒ 3 红；去 tmpdir+exists 放行 ⇒ 3 红；还原即绿。
**gate**：`timeout -k 5 600 npm run check` exit 0（66/66）；`gate.sh --lane l4` pass=3 fail=0。尾巴 3 行：
```
   Start at  19:33:03
   Duration  331ms (transform 203ms, setup 0ms, collect 428ms, tests 60ms, environment 1ms, prepare 477ms)
      Tests  66 passed (66)
```
**commit**：`de17d63 fix(l4): config 按 mtime 热重载、路径键走 realpath、bash 重定向放行临时目录与新文件`（10 文件，ahead=1，干净）
**未决项**：① macOS/APFS 上 `realpath(3)` 未必把大小写规范成磁盘上的名字（Windows 会），APFS 的 `Foo.ts`/`foo.ts` 同键仍需实机验证；不复现则后续要加「大小写不敏感探测」再决定是否小写化。② 引号包住的重定向目标（`cmd > "out.txt"`）本来就被 `maskQuoted` 抹掉，本轮未扩面。③ 版本号/CHANGELOG/tag 由 L0 收口，本 lane 未动。
