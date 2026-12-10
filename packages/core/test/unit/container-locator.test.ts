// TS-only: container locator (spec 06 §1.3) has no Python original.
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  BackgroundTaskRegistry,
  type IContainer,
  locateContainer,
  setContainerLocator,
} from "../../src/index.js";

afterEach(() => setContainerLocator(null));

describe("container locator", () => {
  it("throws until a locator is registered, then returns what the locator returns", () => {
    fc.assert(
      fc.property(fc.anything(), (llmClient) => {
        setContainerLocator(null);
        expect(() => locateContainer()).toThrow("No container locator registered");
        const c = {
          llmClient,
          backgroundTasks: new BackgroundTaskRegistry("container"),
        } as unknown as IContainer;
        setContainerLocator(() => c);
        expect(locateContainer()).toBe(c);
      }),
      { numRuns: 20 },
    );
  });
});
