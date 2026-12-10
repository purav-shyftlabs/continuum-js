import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { settings } from "../../src/pending.js";
import { overrideSettings } from "../../src/settings.js";

const live = settings as unknown as Record<string, unknown>;
const snapshot = { ...live };
const partials = fc.sample(
  fc.dictionary(
    fc.oneof(fc.constantFrom(...Object.keys(live)), fc.stringMatching(/^[a-z][A-Za-z]{0,10}$/)),
    fc.jsonValue(),
  ),
  30,
);

describe("overrideSettings", () => {
  it.for(partials)("applies the patch and restores it after the test", (partial) => {
    expect({ ...live }).toStrictEqual(snapshot); // the previous test's patch was undone
    overrideSettings(partial);
    overrideSettings(partial); // nested override restores to the original, not the first patch
    for (const [k, v] of Object.entries(partial)) expect(live[k]).toStrictEqual(v);
  });

  it("left the singleton as it found it", () => {
    expect({ ...live }).toStrictEqual(snapshot);
  });
});
