// Ported from tests/unit/system_one/test_registry.py @ continuum 2.1.0 (fa2f7de)
// Entry-point plugins become loadSystemOnePlugins() over CONTINUUM_SYSTEM_ONE_PLUGINS; the root
// conftest `container` fixture is the System One part of the container (helpers/container.ts).
import { fileURLToPath } from "node:url";
import { ConfigurationError, pyRepr, settings } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  createClassifier,
  loadSystemOnePlugins,
  registerBackend,
  requireBackend,
  resolveClassifier,
  SystemOneError,
  SystemOneNotConfiguredError,
} from "../../src/index.js";
import { useCleanSystemOneState } from "../helpers/clean-state.js";
import { useContainer } from "../helpers/container.js";
import { FakeClassifier } from "../helpers/fake-classifier.js";

useCleanSystemOneState();

const BUILTIN = ["jev", "laya", "laya-mlx", "local", "openrouter"];
const prefix = fc.stringMatching(/^[a-z][a-z0-9_-]{0,10}$/).filter((p) => !BUILTIN.includes(p));
const model = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9./_-]{0,15}$/);
const pad = fc.stringMatching(/^[ \t]{0,2}$/);
const fake = (m: string) => new FakeClassifier({ model: m });

describe("TestBackendsAreChosenByPrefix", () => {
  it("test_a_registered_prefix_builds_its_backend", () => {
    fc.assert(
      fc.property(prefix, model, pad, pad, (p, m, a, b) => {
        registerBackend(p, fake);
        const backend = createClassifier(`${a}${p}${b}:${a}${m}${b}`);
        expect(backend.model).toBe(m);
        expect(createClassifier(`${p}:${m}`)).not.toBe(backend); // uncached
      }),
    );
  });

  it("test_an_unknown_prefix_is_a_configuration_error", () => {
    fc.assert(
      fc.property(
        prefix.filter((p) => p !== "llm"),
        model,
        (p, m) => {
          const build = () => createClassifier(`${p}:${m}`);
          expect(build).toThrow(ConfigurationError);
          expect(build).toThrow(SystemOneNotConfiguredError);
          expect(build).toThrow(
            `Unknown System One backend '${p}'. Built in: ['jev', 'laya', 'laya-mlx', 'local', 'openrouter']; ` +
              "others register through the 'continuum.system_one' entry-point group.",
          );
        },
      ),
    );
  });

  it("test_a_spec_without_a_model_is_a_configuration_error", () => {
    const malformed = fc.oneof(
      fc.constantFrom(...BUILTIN).chain((p) => fc.constantFrom(p, `${p}:`, `${p}: `)),
      prefix.map((p) => `${p}:  \t`),
      model.map((m) => `:${m}`),
      model.map((m) => ` :${m}`),
    );
    fc.assert(
      fc.property(malformed, (spec) => {
        let err: unknown;
        try {
          createClassifier(spec);
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(ConfigurationError);
        expect(err).toBeInstanceOf(SystemOneError);
        expect((err as Error).message).toBe(
          `System One backend spec ${pyRepr(spec)} must look like '<backend>:<model>', ` +
            "e.g. 'jev:jev-latest' or 'local:cross-encoder/nli-deberta-v3-small'.",
        );
        expect((err as SystemOneNotConfiguredError).context).toEqual({
          config_key: "system_one_backend",
        });
      }),
    );
  });

  it("test_there_is_no_llm_prefix", () => {
    fc.assert(
      fc.property(model, (m) => {
        const build = () => createClassifier(`llm:${m}`);
        expect(build).toThrow(ConfigurationError);
        expect(build).toThrow(
          / entry-point group\. A general-purpose LLM is not a System One backend; leave the seam's switch off to use the LLM\.$/,
        );
      }),
    );
  });

  it("test_the_same_spec_returns_the_same_instance", () => {
    fc.assert(
      fc.property(prefix, model, model, (p, m1, m2) => {
        fc.pre(m1 !== m2);
        const factory = vi.fn(fake);
        registerBackend(p, factory);
        const first = resolveClassifier(`${p}:${m1}`);
        expect(resolveClassifier(`${p}:${m1}`)).toBe(first);
        expect(resolveClassifier(`${p}:${m2}`)).not.toBe(first);
        expect(factory).toHaveBeenCalledTimes(2);
        // Re-registering the prefix drops the instances the old factory built.
        registerBackend(p, fake);
        expect(resolveClassifier(`${p}:${m1}`)).not.toBe(first);
      }),
    );
  });

  // Dynamic imports run slowly on Deno under full-suite load; 10s default flaked there.
  it("test_third_party_backends_load_through_entry_points", { timeout: 60_000 }, async () => {
    const plugin = fileURLToPath(new URL("../helpers/plugin.ts", import.meta.url));
    // Python patches entry_points() to only the fakes; a dir without package.json skips the dep scan.
    const cwd = fileURLToPath(new URL("../helpers/", import.meta.url));
    await fc.assert(
      fc.asyncProperty(prefix, model, async (p, m) => {
        vi.stubEnv(
          "CONTINUUM_SYSTEM_ONE_PLUGINS",
          `other=${plugin}#makeClassifier, ${p}=${plugin}#makeClassifier`,
        );
        await loadSystemOnePlugins(cwd);
        const backend = createClassifier(`${p}:${m}`);
        expect(backend.model).toBe(m);
        expect(backend.name).toBe("fake");
      }),
      { numRuns: 20 },
    );
  });
});

describe("TestResolvingTheBackendForASeam", () => {
  const container = useContainer();

  it("test_nothing_configured_is_a_configuration_error", () => {
    expect(() => resolveClassifier()).toThrow(SystemOneNotConfiguredError);
    expect(() => resolveClassifier(null)).toThrow(
      "No System One backend is configured. Set SYSTEM_ONE_BACKEND (e.g. 'jev:jev-latest'), " +
        "call container.set_system_one_classifier(...), or give the seam its own backend spec.",
    );
  });

  it("test_the_container_supplies_the_default", () => {
    fc.assert(
      fc.property(model, (m) => {
        const backend = fake(m);
        container.current.setSystemOneClassifier(backend);
        expect(resolveClassifier()).toBe(backend);
      }),
    );
  });

  it("test_settings_supply_the_default_when_the_container_has_none", () => {
    fc.assert(
      fc.property(prefix, model, (p, m) => {
        registerBackend(p, fake);
        container.current.setSystemOneClassifier(null);
        settings.systemOneBackend = `${p}:${m}`; // reset by useCleanSystemOneState()
        expect(resolveClassifier().model).toBe(m);
      }),
    );
  });

  it("test_a_seams_own_spec_overrides_the_default", () => {
    fc.assert(
      fc.property(prefix, model, model, (p, own, dflt) => {
        registerBackend(p, fake);
        container.current.setSystemOneClassifier(fake(dflt));
        expect(resolveClassifier(`${p}:${own}`).model).toBe(own);
      }),
    );
  });
});

describe("TestRequiringABackendAtConstruction", () => {
  const container = useContainer();
  const seam = fc.stringMatching(/^[A-Z][A-Za-z]{2,12} '[a-z]{1,8}'$/);

  it("test_it_raises_when_nothing_is_configured", () => {
    fc.assert(
      fc.property(seam, (s) => {
        const check = () => requireBackend(null, { seam: s });
        expect(check).toThrow(SystemOneNotConfiguredError);
        expect(check).toThrow(
          `${s} is set to use the System One classifier, but no backend is configured. ` +
            "Set SYSTEM_ONE_BACKEND (e.g. 'jev:jev-latest'), call " +
            "container.set_system_one_classifier(...) before building the agent, or give the " +
            "seam its own backend spec.",
        );
      }),
    );
  });

  it("test_it_passes_with_an_explicit_spec", () => {
    fc.assert(
      fc.property(fc.oneof(prefix, fc.constantFrom(...BUILTIN)), model, seam, (p, m, s) => {
        // Only parsed: neither a registration nor a built backend is needed.
        expect(requireBackend(`${p}:${m}`, { seam: s })).toBeUndefined();
      }),
    );
  });

  it("test_it_passes_with_a_settings_default", () => {
    fc.assert(
      fc.property(fc.constantFrom(...BUILTIN), model, seam, (p, m, s) => {
        settings.systemOneBackend = `${p}:${m}`;
        expect(requireBackend(null, { seam: s })).toBeUndefined();
      }),
    );
  });

  it("test_it_passes_with_a_container_backend", () => {
    fc.assert(
      fc.property(model, seam, (m, s) => {
        container.current.setSystemOneClassifier(fake(m));
        expect(requireBackend(undefined, { seam: s })).toBeUndefined();
      }),
    );
  });

  it("test_it_does_not_build_the_backend", () => {
    fc.assert(
      fc.property(prefix, model, seam, (p, m, s) => {
        const built = vi.fn(fake);
        registerBackend(p, built);
        settings.systemOneBackend = `${p}:${m}`;
        requireBackend(null, { seam: s });
        requireBackend(`${p}:${m}`, { seam: s });
        expect(built).not.toHaveBeenCalled();
      }),
    );
  });
});
