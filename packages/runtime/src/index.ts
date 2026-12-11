// @shyftlabs/continuum-runtime (port of continuum.core container and health). Importing this package registers
// the global container with @shyftlabs/continuum-core's locator, so leaf packages reach it. Also the SDK
// lifecycle (06-WP8); `./core` mirrors continuum.core and `./compat` has the snake_case aliases.
export {
  Container,
  ContainerConfig,
  type ContainerConfigInit,
  getContainer,
  resetContainer,
} from "./container.js";
export { checkAllHealth, getHealthChecker, HealthCheck, type HealthCheckFn } from "./health.js";
export { healthInternals } from "./health-checks.js";
export {
  HealthCheckResult,
  type HealthCheckResultInit,
  HealthStatus,
  OverallHealthResult,
} from "./health-types.js";
export {
  _resetLifecycleManager,
  getLifecycleManager,
  initializeOrchestrator,
  OrchestratorLifecycle,
  type OrchestratorLifecycleOptions,
  type ShutdownCallback,
  shutdownOrchestrator,
} from "./lifecycle.js";
export { lifecycleInternals, type TemporalModuleLike } from "./lifecycle-clients.js";
export {
  ConfigurationError as ConfigValidationIssue,
  InitializationResult,
  LifecycleState,
  validateConfiguration,
} from "./lifecycle-config.js";
export { TimeoutError, withTimeout } from "./timeout.js";
export { VERSION } from "./version.js";
