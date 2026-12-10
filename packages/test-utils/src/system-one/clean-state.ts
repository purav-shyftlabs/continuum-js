import { afterEach, beforeEach } from "vitest";
import { clearClassifierCache, resetContainer } from "../pending.js";
import { overrideSettings } from "../settings.js";

/**
 * `_clean_system_one_state`: every test starts with no backend, the kill switch off, a fresh
 * container and no cached classifiers. Call once at the top of each System One test file.
 */
export function useCleanSystemOneState(): void {
  beforeEach(() => {
    overrideSettings({ systemOneBackend: null, systemOneDisabled: false });
    resetContainer();
    clearClassifierCache();
  });
  afterEach(() => {
    clearClassifierCache();
    resetContainer();
  });
}
