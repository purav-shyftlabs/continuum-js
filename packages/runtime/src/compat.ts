// `@shyftlabs/continuum-runtime/compat`: snake_case aliases of the camelCase API (spec 06 §1.2), so mechanically
// ported call sites work. Classes keep their Python names and come from the main entry.
export { getContainer as get_container, resetContainer as reset_container } from "./container.js";
export {
  checkAllHealth as check_all_health,
  getHealthChecker as get_health_checker,
} from "./health.js";
export {
  getLifecycleManager as get_lifecycle_manager,
  initializeOrchestrator as initialize_orchestrator,
  shutdownOrchestrator as shutdown_orchestrator,
} from "./lifecycle.js";
export { validateConfiguration as validate_configuration } from "./lifecycle-config.js";
