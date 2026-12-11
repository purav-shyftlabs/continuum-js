// @shyftlabs/continuum-cli: port of continuum.cli (the `continuum` command) and the bundled infra assets.
export {
  buildComposeCommand,
  composeFilePath,
  LIFECYCLE_ALL_PROFILES,
  PROFILES,
  PROJECT_NAME,
  type ProfileSpec,
} from "./compose.js";
export {
  _isWeakMinioSecret,
  _userValue,
  applyManagedEnv,
  ensureMinioSecret,
  MANAGED_BEGIN,
  MANAGED_END,
  renderManagedBlock,
} from "./env.js";
export {
  _cmdConfigPath,
  _cmdDown,
  _cmdLogs,
  _cmdStatus,
  _cmdUp,
  _dockerAvailable,
  buildParser,
  type CommandHandler,
  DEFAULT_PIN_FILE,
  main,
  parseArgs,
} from "./main.js";
export {
  _cmdMcpApprove,
  _cmdMcpDiff,
  _cmdMcpInspect,
  _cmdMcpRename,
  _readCatalogues,
  type CliArgs,
} from "./mcp-commands.js";
export { VERSION } from "./version.js";
