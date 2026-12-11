// Public barrel of @shyftlabs/continuum-session (continuum/session/__init__.py). The Redis providers are in
// @shyftlabs/continuum-session-redis (importing it registers "redis").
export { BaseSessionProvider, sessionMessagesKey, sessionMetadataKey } from "./base.js";
export { SessionClient, type SessionClientOptions } from "./client.js";
export {
  getGlobalSessionClient,
  initializeGlobalSessionClient,
  resetGlobalSession,
} from "./client-global.js";
export {
  type AddMessageOptions,
  type FactFilter,
  internals as sessionClientInternals,
  type MemoryClientLike,
  type OnStored,
  type ProviderArgs,
  type ProviderMethod,
  type ProviderResult,
  type RelevantMemoriesOptions,
  type SessionClientLike,
} from "./client-support.js";
export { SessionConfig, type SessionConfigFields, type SessionConfigInit } from "./config.js";
export * from "./exceptions.js";
export {
  computeSessionId,
  derivePlaintextKey,
  HASHED_PREFIX,
  hashKey,
  legacySessionId,
} from "./identity.js";
export {
  describe,
  type EvaluateOwnershipOptions,
  evaluateOwnership,
  MISMATCH,
  NO_PRINCIPAL,
  OwnershipCheck,
  type OwnershipMode,
  UNVERIFIABLE,
} from "./ownership.js";
export { bindPrincipal, getPrincipal, resetPrincipal, setPrincipal } from "./principal.js";
export {
  createProvider,
  getProviderClass,
  isRedisAvailable,
  listProviders,
  type MemorySessionEntry,
  MemorySessionProvider,
  PROVIDER_REGISTRY,
  registerProvider,
  type SessionProviderClass,
} from "./providers/index.js";
export {
  ChatMessage,
  generateSessionId,
  Session,
  SessionMessage,
  SessionMetadata,
  type SessionMetadataInit,
} from "./types.js";
export { VERSION } from "./version.js";
