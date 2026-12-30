// scripts/release/registry/index.mjs — B2 对外统一入口（一次性准备 + 日常启动/导入/安装/清理）
//
// 供 B3/B4 复用：只通过本入口调用，不要复制选包、打包或发布判据。
//   - 一次性准备 / 材料核对：prepare.mjs（不联网、不安装、缺材料报 77）
//   - 日常启动 / 导入 / 请求证据 / 消费者安装 / 清理：runtime.mjs

export {
  EXIT_CODES,
  MATERIAL_KINDS,
  REGISTRY_TOOL,
  RegistryError,
  assertMaterialsReady,
  assertRegistryToolsReady,
  checkMaterials,
  inspectMaterial,
  inspectPreparedTool,
  inspectToolInputs,
  isPrerequisiteMissingError,
  prepareRegistryTools,
  preparedToolDir,
  readTarballPackageJson,
  sha1Shasum,
  sha256File,
  sha512Sri,
  toolInputsDir,
} from "./prepare.mjs";

export {
  DEFAULT_PROJECT_ROOT,
  activeChildProcesses,
  clientEnvironment,
  importMaterials,
  installPackage,
  registryInfo,
  startRegistry,
  stopRegistry,
  verifyMaterialsPresent,
  waitForNoChildren,
} from "./runtime.mjs";
