// TS-only: registry paths with no Python test of their own: no container registered (falls back to
// SYSTEM_ONE_BACKEND), built-in prefixes awaiting their backends, package.json plugin discovery.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settings } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  clearClassifierCache,
  createClassifier,
  loadSystemOnePlugins,
  registerBackend,
  resolveClassifier,
  SystemOneNotConfiguredError,
} from "../../src/index.js";
import { useCleanSystemOneState } from "../helpers/clean-state.js";
import { FakeClassifier } from "../helpers/fake-classifier.js";

useCleanSystemOneState();

const prefix = fc.stringMatching(/^q[a-z0-9_]{0,8}$/);
const model = fc.stringMatching(/^[a-z0-9][a-z0-9.-]{0,10}$/);

describe("registry without a runtime container", () => {
  it("builds the SYSTEM_ONE_BACKEND default once and caches it", () => {
    fc.assert(
      fc.property(prefix, model, (p, m) => {
        registerBackend(p, (x) => new FakeClassifier({ model: x }));
        settings.systemOneBackend = `${p}:${m}`;
        const first = resolveClassifier();
        expect(first.model).toBe(m);
        expect(resolveClassifier()).toBe(first);
      }),
    );
  });

  it("a built-in prefix fails loudly until its backend is ported", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("jev", "openrouter", "laya", "laya-mlx"), // jev/openrouter: no API key; laya: not ported
        model,
        (p, m) => {
          clearClassifierCache();
          expect(() => createClassifier(`${p}:${m}`)).toThrow(SystemOneNotConfiguredError);
          // A runtime registration wins over the built-in, as in Python.
          registerBackend(p, (x) => new FakeClassifier({ model: x }));
          expect(createClassifier(`${p}:${m}`).model).toBe(m);
        },
      ),
    );
  });
});

describe("loadSystemOnePlugins", () => {
  it("reads continuum.systemOne from each direct dependency's package.json", async () => {
    await fc.assert(
      fc.asyncProperty(prefix, model, fc.boolean(), async (p, m, dev) => {
        const root = await mkdtemp(join(tmpdir(), "s1-plugins-"));
        try {
          const dep = join(root, "node_modules", "acme-s1");
          await mkdir(dep, { recursive: true });
          const deps = { "acme-s1": "1.0.0" };
          await writeFile(
            join(root, "package.json"),
            JSON.stringify(dev ? { devDependencies: deps } : { dependencies: deps }),
          );
          await writeFile(
            join(dep, "package.json"),
            JSON.stringify({
              name: "acme-s1",
              main: "index.mjs",
              continuum: { systemOne: { [p]: "acme-s1/index.mjs#make" } },
            }),
          );
          await writeFile(
            join(dep, "index.mjs"),
            "export const make = (model) => ({ name: 'acme', model, capabilities: null, classify: async () => null });",
          );
          await loadSystemOnePlugins(root);
          const backend = createClassifier(`${p}:${m}`);
          expect([backend.name, backend.model]).toEqual(["acme", m]);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }),
      { numRuns: 10 },
    );
  });

  it("refuses a plugin that exports no factory", async () => {
    const root = await mkdtemp(join(tmpdir(), "s1-plugins-"));
    try {
      await writeFile(join(root, "bad.mjs"), "export const make = 42;");
      vi.stubEnv("CONTINUUM_SYSTEM_ONE_PLUGINS", "bad=./bad.mjs#make");
      await expect(loadSystemOnePlugins(root)).rejects.toThrow(SystemOneNotConfiguredError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
