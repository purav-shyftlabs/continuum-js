// Port of continuum/agent/interfaces/__init__.py: contracts for extensibility and testability.
// TS interfaces are types only; `isForkable` is the runtime check for the Forkable protocol.
export type { IExecutor, IStreamExecutor } from "./executor-interface.js";
export { type Forkable, isForkable, type ResumeFromOptions } from "./forkable.js";
export type { IHandoffExecutor, IMessageBuilder, IToolHandler } from "./handler-interface.js";
export type {
  IContextService,
  IExecutionService,
  IMemoryService,
  ISessionService,
  IToolService,
  SaveMessagesBaseOptions,
} from "./service-interface.js";
