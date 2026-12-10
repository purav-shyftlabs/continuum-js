// continuum.agent.persistence: run state in Redis (hot storage).
export {
  getGlobalStateManager,
  initializeGlobalStateManager,
  RunStateManager,
  type RunStateManagerOptions,
  type RunStateRedis,
} from "./state.js";
