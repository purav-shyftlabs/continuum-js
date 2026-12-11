// Core's copy of @shyftlabs/continuum-test-utils overrideSettings: core's composite tsconfig cannot include
// test-utils sources. Patches the live settings singleton until the current test finishes.
import { onTestFinished } from "vitest";
import { type SettingsValues, settings } from "../../../src/index.js";

export function overrideSettings(partial: Partial<SettingsValues>): void {
  const live = settings as unknown as Record<string, unknown>;
  const saved = Object.keys(partial).map((k) => [k, live[k]] as const);
  Object.assign(live, partial);
  onTestFinished(() => {
    for (const [k, v] of saved.reverse()) live[k] = v;
  });
}
