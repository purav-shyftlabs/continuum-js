// Public barrel of @shyftlabs/continuum-memory (continuum/memory/__init__.py). Python silences mem0's
// spaCy/fastembed loggers here; mem0-TS prints no such warnings, so there is nothing to silence.
export {
  BaseMemoryProvider,
  type MemoryAddOptions,
  type MemoryGetAllOptions,
  type MemoryMessages,
  type MemoryScopeOptions,
  type MemorySearchOptions,
  type MemoryUpdateOptions,
  type PreStoreFilter,
} from "./base.js";
export {
  getGlobalMemoryClient,
  initializeGlobalMemory,
  MemoryClient,
  type MemoryClientAddOptions,
  type MemoryClientGetAllOptions,
  type MemoryClientOptions,
  type MemoryClientSearchOptions,
  type MemoryPolicyOptions,
  resetGlobalMemory,
} from "./client.js";
export { MemoryAccessDeniedError, type MemoryAccessDeniedErrorOptions } from "./client-errors.js";
export {
  type Mem0Config,
  MemoryConfig,
  type MemoryConfigFields,
  type MemoryConfigInit,
} from "./config.js";
export * from "./exceptions.js";
export { IntelligentMemoryClient, type IntelligentMemoryClientOptions } from "./intelligence.js";
export {
  IntelligenceConfig,
  type IntelligenceConfigFields,
  type IntelligenceLlm,
} from "./intelligence-config.js";
export { JsonDecodeError } from "./intelligence-json.js";
export {
  createProvider,
  getProviderClass,
  isMem0Available,
  listProviders,
  type MemoryProviderClass,
  type MemoryProviderConfig,
  PROVIDER_REGISTRY,
  registerProvider,
} from "./providers/index.js";
export * from "./scopes.js";
export * from "./types.js";
export { VERSION } from "./version.js";
