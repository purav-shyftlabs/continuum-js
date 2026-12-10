import { onTestFinished } from "vitest";
import { type SettingsValues, settings } from "./pending.js";

/** Patch fields of the live settings singleton for the current test (`monkeypatch.setattr(settings, ...)`). */
export function overrideSettings(partial: Partial<SettingsValues> | Record<string, unknown>): void {
  const live = settings as unknown as Record<string, unknown>;
  const saved = Object.keys(partial).map((k) => [k, Object.hasOwn(live, k), live[k]] as const);
  Object.assign(live, partial);
  onTestFinished(() => {
    for (const [k, had, v] of saved.reverse()) {
      if (had) live[k] = v;
      else delete live[k];
    }
  });
}
