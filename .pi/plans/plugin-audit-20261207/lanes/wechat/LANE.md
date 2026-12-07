# LANE wechat — pi-wechat-gateway（审计 §1.1 / §2.3 / §2.8 / §2.10）

## ① 边界
- 只改 `pi-wechat-gateway/**`（9 个文件 + 1 个新测试）。未 git add/commit/stash，未 npm install，
  未跑仓级全量测试，未碰根 `package.json`/`package-lock.json`/`.github/`/`README.md`/`registry.tsv`，未 bump version。
- 未改他包文件（`git status` 里 handoff/web-search 的改动是并行 lane 的，不是本 lane 产出）。

## ② 改动清单（file:line）
1. **§1.1 单元按运行态生成**
   - `systemd/pi-wechat-gateway.service:1-14,27,31,37` 改为**模板/示例**：只有占位符 `@NODE@` / `@PKG_ROOT@` / `@BIN@`；
     `WorkingDirectory=@PKG_ROOT@`（:27）、`ExecStart=@NODE@ @BIN@ run`（:31）、
     `EnvironmentFile=-%h/.config/pi-wechat-gateway.env`（:37）；删掉 `7890` 代理行、`ustc.edu.cn/edu.cn`
     no_proxy、`~/pi-plugins/...` 的 Description/Documentation 本机路径。
   - `src/main.ts:167` `packageRoot()`；`:184` `parseExecStart()`；`:217` `execStartTargets()`；
     `:225` `renderUnit(template, {execPath, packageRoot})`（**纯函数**，含 systemd 参数引号/`%%` 转义）；
     `:234` `missingExecStartTargets()`；`:259` `install()` 改为「读模板 → `process.execPath` + 包根渲染 → 写单元 →
     daemon-reload/enable → **写完再自检盘上那份 ExecStart 目标存在**」，缺失则删单元 + `disable` + 退出 78；
     systemctl 失败时也会删掉半成品单元。`ExecStart` 用 `bin/pi-wechat-gateway.mjs`（不用 `src/main.ts`）。
   - `test/unit-render.test.mjs`（新增 4 例）：临时 HOME + 假包根 → 单元无 `pi-plugins|7890|/home/`、
     `ExecStart` 目标真实存在；阴性控制（包根没 bin ⇒ 自检必红）；首装引导顺序；install 无 systemd ⇒ 退出 4。
2. **§1.1/⑤ 首装引导 + linger**：`src/main.ts:242 installNextSteps()` 打印 **login → start → status**（1/2/3 编号）
   + `loginctl enable-linger $USER` + 排障一行；`README.md:8-30` 安装节同步这三步（:16-20）、linger（:26-27）、排障一行（:30）。`install` 在 systemd 不可用（`PI_WECHAT_SYSTEMD=off`/无 user 会话）
   时 **exit 4 + 人话**（给出 `pi-wechat-gateway run` 退路），且不写任何单元（`src/main.ts:260-264`）。
3. **§2.10 退出码**：`src/main.ts:50-60` 命名常量 `EXIT_OK/FAILURE/USAGE/PRECONDITION/ENV/CONFIG(78)`，
   全文替换字面量：无凭据 3、单元未装 **4→3**（前置）、systemd 不可用 4、vendor 探针缺符号 **4→78**（配置）、
   用法/`--yes` 2、操作失败 1。`README.md:63-66,205` 退出码表同步；`src/vendor-probe.ts:11` 注释同步；
   单元 `RestartPreventExitStatus=3 4` → **`3 78`**（:48），`test/crash.test.mjs:104-126`、`test/vendor-probe.test.mjs:111,127` 跟着改。
4. **§2.8 元数据**：`package.json:24-26` 加 `exports: {".": "./src/main.ts"}`（选 `"."` 而非 `"./cli"`：本包只有一个
   程序化入口就是这份 CLI 模块，`src/` 其余文件不是公开 API；JSON 无注释，理由写进 `README.md:46-47`）；
   `repository.url` → `https://github.com/xiaquwan1001/pi-plugins` + `directory: "pi-wechat-gateway"`，`homepage`/`bugs` 同步。
5. **§2.3 协议版本常量**：`src/mcp.ts:30-35` `SUPPORTED_PROTOCOL_VERSIONS` 仍是模块级 `export`，加注释说明
   「由 contract-check 对拍 pi-mcp、值/顺序不要就地改」，**行为与取值零变更**。

## ③ 验收读数（仓库根执行）
- `npm test -w pi-wechat-gateway` → `ℹ tests 91 / pass 90 / fail 0 / skipped 1`（+4 新例；skip 是 pi-auto 不在时
  的跨包对拍，原有行为）。另有 `npm run check` → `check ok`，`npm run smoke` → `import smoke ok`。
- `npm pack --dry-run -w pi-wechat-gateway` → `total files: 25`（模板随包发布，无新增依赖）。
- `bash .pi/plans/plugin-audit-20261207/gate.sh --lane wechat` → **rc=0**，`SUMMARY pass=9 fail=0 skip=0`：
  W1 模板化 / W2 单元无本机路径 / W3 EnvironmentFile / W4 linger / W5 自检 / W6 退出码 78 / W7 exports /
  test / pack 全 PASS。
- 手工渲染核对（真实包根）：`WorkingDirectory=/…/pi-wechat-gateway`、
  `ExecStart=/…/fnm/…/bin/node /…/pi-wechat-gateway/bin/pi-wechat-gateway.mjs run`、`missing: []`。

## ④ 未做 / 风险 / 跨 lane
- **未在本机跑 `pi-wechat-gateway install`**（会改真实 `~/.config/systemd/user` 与生产单元）——「生成单元」这条
  路径由单测 + 手工渲染覆盖，实际落盘/enable 留给 L0 在复核后执行（建议：先 `install`，再 `systemctl --user
  cat pi-wechat-gateway` 核对，最后 `loginctl enable-linger $USER`）。
- **vendor 探针退出码 4→78 是刻意的行为变更**：任务 §2.10 把「vendor 探针缺符号」归到 78（配置），所以单元
  `RestartPreventExitStatus` 同步改成 `3 78`。若线上已有旧单元，需重跑 `install` 才生效（旧单元仍写 `3 4`，
  vendor 失败时会空转约 110s 再进 failed —— 不是错，只是不最优）。
- `pi-wechat-gateway/CHANGELOG.md` **按 lane 表归 gates lane**，本 lane 未写 `## Unreleased`（请 gates 补：单元模板化、
  退出码 78、exports/repository）。同文件第 12 行仍记着旧的 `RestartPreventExitStatus=3 4`（历史条目，保留即可）。
- `exports: {".": "./src/main.ts"}` 会挡掉深引 `pi-wechat-gateway/src/*.ts`；已核实仓内无此类 import
  （contract-check 走文件路径读，不走包 specifier）。
- 模板的 `Description` 去掉仓库路径、`Documentation=` 整行删掉：gate W2 禁止 `pi-plugins` 字面量，而唯一真实的
  文档 URL 恰好含这个词；改成注释指向包内 `README.md`（`systemd/pi-wechat-gateway.service:9`）。
- 跨 lane：gates lane 之后给 pi-mcp 版本对拍加机检时，请对 `src/mcp.ts` 的 `SUPPORTED_PROTOCOL_VERSIONS`
  （4 个值：2025-11-25 / 2025-06-18 / 2025-03-26 / 2024-11-05）。
