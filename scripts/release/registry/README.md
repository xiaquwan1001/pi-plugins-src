# scripts/release/registry — B2 本地临时 registry 与依赖准备

设计报告 §4.2–4.3。一次性准备与日常启动分开；不给任何发布包增加运行时依赖。

## 开发验证

从仓根运行 `node scripts/release/registry/consumer.mjs`，按需使用 npm 在仓外准备锁定的 Verdaccio 和 `pi-hub-client@0.1.7`，禁用安装脚本并核验包名、版本与 SRI；已有合格材料直接复用。日常 CI 自动执行这一步，本地首次使用可显式执行，不需要准备离线审计归档。安装待验工作区包时仍只用本次提交快照，不从 npm 补装旧版本。

## 只读预检（`prepare.mjs`）

- 锁定 Verdaccio `6.11.6`。受控输入：`tools/package.json`、`tools/package-lock.json`
  （SHA256 分别锁定在 `REGISTRY_TOOL.packageJsonSha256` / `packageLockSha256`）。
- 已准备工具目录按项目根解析：`<state>/cache/b2/verdaccio-6.11.6`（`<state>` 与
  `scripts/release/baseline.mjs` 的 `baselinePaths()` 一致），内含 `node_modules/verdaccio`
  与同目录 `package.json` / `package-lock.json`。
- `prepareRegistryTools(projectRoot)` 只核对工具输入/已准备目录/依赖材料，返回
  `{ status: "ready" | "missing", exitCode, gaps, nextSteps }`；缺材料 `exitCode=77`，
  **不自动联网安装**。联网准备由上面的显式入口执行。

## 日常使用（`runtime.mjs`，统一从 `index.mjs` 导入）

```js
import {
  startRegistry, importMaterials, verifyMaterialsPresent,
  installPackage, stopRegistry, activeChildProcesses,
} from "./scripts/release/registry/index.mjs";

// 材料描述：仓外自有包 / 必要 peer / 第三方依赖 / 本批候选都用同一结构
const materials = [
  { name: "pi-hub-client", version: "0.1.7", sri: "sha512-...", tarball: "/abs/path.tgz", kind: "out-of-repo-self" },
  { name: "pi-fixture-lib", version: "1.0.0", sri: "sha512-...", tarball: "/abs/path.tgz", kind: "candidate" },
];
// 缺口检查（未备齐报 77）
// checkMaterials(materials) -> { ready, exitCode, checked, gaps, missing }

const registry = await startRegistry(); // 127.0.0.1 随机端口，无 uplinks，独立 HOME/配置/存储
await importMaterials(registry, materials); // 仅导入本实例，设置 latest
await verifyMaterialsPresent(registry, materials); // 运行中丢失/摘要不符 -> code exitCode 1
const installed = await installPackage(registry, {
  name: "pi-fixture-app",
  expectedIntegrity: { "pi-fixture-app": "sha512-..." },
});
const evidence = await stopRegistry(registry); // 关闭 server、删除临时目录，返回请求证据
```

- 请求证据（`registryInfo(registry).requests` / `stopRegistry` 返回值）只含方法、路径、
  状态码、时间和回环地址；不读取请求头、凭据或查询串。
- 客户端安装使用独立空缓存与独立 npmrc（`clientEnvironment`），禁用 scripts/audit/fund，
  `--fetch-retries=0`；安装后核对锁文件来源均为本实例回环地址与期望 SRI。
- 清理：`stopRegistry(handle)` 幂等，真实关闭 server/连接并删除实例目录；
  子进程（npm）按独立进程组管理，超时 `SIGKILL` 进程组并等待退出；
  `activeChildProcesses()` 用于断言不遗留本任务进程。禁止通配 `pkill`/`killall`。
