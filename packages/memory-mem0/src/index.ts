// Public barrel of @shyftlabs/continuum-memory-mem0: the mem0 memory provider and its pre-write gate.
// Importing it registers the "mem0" provider when mem0ai is installed, as Python's
// continuum/memory/providers/__init__.py does when `mem0` imports.
import { registerProvider } from "@shyftlabs/continuum-memory";
import { MEM0_AVAILABLE } from "./mem0-module.js";
import { Mem0Provider } from "./mem0-provider.js";

if (MEM0_AVAILABLE) registerProvider("mem0", Mem0Provider);

export {
  assertMem0Credentials,
  GEMINI_MISSING_CREDENTIALS,
  OPENAI_MISSING_CREDENTIALS,
} from "./credentials.js";
export {
  _allowed,
  _EXPECTED,
  type ActivePreStoreFilter,
  activePreStoreFilter,
  assertMem0SeamIntact,
  buildFilteredMemoryClass,
  type FilteredMemoryClass,
  filteredMemory,
  Mem0SeamError,
  type PreStoreFilter,
  usePreStoreFilter,
} from "./filtered-memory.js";
export { toMem0TsConfig } from "./mem0-config.js";
export {
  loadMem0Memory,
  MEM0_AVAILABLE,
  type Mem0Memory,
  type Mem0MemoryClass,
} from "./mem0-module.js";
export { _loggableConfig, Mem0Provider, type Mem0ProviderOptions } from "./mem0-provider.js";
export { VERSION } from "./version.js";
