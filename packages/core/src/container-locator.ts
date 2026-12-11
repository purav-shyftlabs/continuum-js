// Container locator (spec 06 section 1.3): the DI container lives in @shyftlabs/continuum-runtime, which
// imports the leaf packages, so leaf packages reach it through this hook instead of importing it.
import type { BackgroundTaskRegistry } from "./background-tasks.js";

/**
 * What leaf packages may read from the DI container (Python `get_container()`). Members typed
 * `unknown` belong to packages core cannot import; callers narrow them to their own interfaces.
 */
export interface IContainer {
  readonly llmClient: unknown;
  readonly memoryClient: unknown;
  readonly sessionClient: unknown;
  readonly sessionProvider: unknown;
  readonly connectors: unknown;
  readonly backgroundTasks: BackgroundTaskRegistry;
  readonly langfuseClient: unknown;
  readonly tracingManager: unknown;
  readonly toolExecutor: unknown;
  readonly systemOneClassifier: unknown;
}

let locator: (() => IContainer) | null = null;

/** Registers the function that returns the global container (the runtime does this on import); null unregisters. */
export function setContainerLocator(fn: (() => IContainer) | null): void {
  locator = fn;
}

/** The global container; throws when no runtime has registered a locator. */
export function locateContainer(): IContainer {
  if (!locator) {
    throw new Error("No container locator registered: import @shyftlabs/continuum-runtime first");
  }
  return locator();
}
