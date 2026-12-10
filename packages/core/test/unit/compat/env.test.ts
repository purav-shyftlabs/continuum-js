import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureEnv, env } from "../../../src/index.js";

const name = fc.stringMatching(/^CONTINUUM_TEST_[A-Z0-9_]{1,12}$/);

describe("env", () => {
  afterEach(() => configureEnv(undefined));

  it("reads process.env when nothing is injected", () => {
    fc.assert(
      fc.property(name, fc.string(), (k, v) => {
        vi.stubEnv(k, v);
        expect(env(k)).toBe(v);
        vi.unstubAllEnvs();
        expect(env(k)).toBeUndefined();
      }),
    );
  });

  it("an injected record replaces the process environment", () => {
    fc.assert(
      fc.property(name, fc.string(), fc.string(), (k, injected, real) => {
        vi.stubEnv(k, real);
        configureEnv({ [k]: injected });
        expect(env(k)).toBe(injected);
        expect(env(`${k}_UNSET`)).toBeUndefined();
        configureEnv(undefined);
        vi.unstubAllEnvs();
      }),
    );
  });
});
