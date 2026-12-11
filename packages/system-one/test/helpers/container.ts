// The root conftest `container` fixture, reduced to the System One part of core/container.py.
// shortcut: stand-in for the 06 Container until @shyftlabs/continuum-runtime lands; use its fixture then.
import { type IContainer, setContainerLocator, settings } from "@shyftlabs/continuum-core";
import { afterEach, beforeEach } from "vitest";
import { resolveClassifier, type SystemOneClassifier } from "../../src/index.js";

export class FakeContainer {
  private classifier: SystemOneClassifier | null = null;

  /** Built from SYSTEM_ONE_BACKEND on first access when none was set (never cached as null). */
  get systemOneClassifier(): SystemOneClassifier | null {
    if (this.classifier === null && settings.systemOneBackend) {
      this.classifier = resolveClassifier(settings.systemOneBackend);
    }
    return this.classifier;
  }

  setSystemOneClassifier(classifier: SystemOneClassifier | null): void {
    this.classifier = classifier;
  }

  hasSystemOneClassifier(): boolean {
    return this.classifier !== null;
  }
}

/** Registers a fresh container for each test and unregisters it after; returns a live handle. */
export function useContainer(): { readonly current: FakeContainer } {
  const handle = { current: new FakeContainer() };
  beforeEach(() => {
    handle.current = new FakeContainer();
    setContainerLocator(() => handle.current as unknown as IContainer);
  });
  afterEach(() => setContainerLocator(null));
  return handle;
}
