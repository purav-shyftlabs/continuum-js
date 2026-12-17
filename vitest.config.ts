// Vitest projects (spec 08 §2). `pnpm test` runs unit + conformance; the others run on demand.
import { existsSync, readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

// Every @shyftlabs/continuum-* package shares one version (changesets "fixed" group), so the build-time
// define can be taken from core when tests import a package's src directly.
const { version } = JSON.parse(readFileSync("packages/core/package.json", "utf8")) as {
  version: string;
};

// Loads the repo .env; added by @shyftlabs/continuum-test-utils (08-WP2), skipped until it exists.
const loadEnv = "packages/test-utils/src/setup/load-env.ts";

export default defineConfig({
  define: { __CONTINUUM_VERSION__: JSON.stringify(version), __CONTINUUM_CJS__: "false" },
  // One module identity: every @shyftlabs/continuum-<pkg> import resolves to its src (exports point at dist),
  // so the settings singleton and logger registry are shared by all packages and test-utils.
  resolve: {
    alias: [
      {
        // The unscoped umbrella package (packages/continuum) and its ./temporal subpath.
        find: /^shyftlabs-continuum-ts$/,
        replacement: `${import.meta.dirname}/packages/continuum/src/index.ts`,
      },
      {
        find: /^shyftlabs-continuum-ts\/temporal$/,
        replacement: `${import.meta.dirname}/packages/continuum/src/temporal.ts`,
      },
      {
        find: /^@shyftlabs\/continuum-([a-z0-9-]+)$/,
        replacement: `${import.meta.dirname}/packages/$1/src/index.ts`,
      },
      {
        // A subpath whose entry is a directory index (tools/attention).
        find: /^@shyftlabs\/continuum-tools\/attention$/,
        replacement: `${import.meta.dirname}/packages/tools/src/attention/index.ts`,
      },
      {
        // The agent subpaths whose entry is a directory index (docs/agent.md imports them).
        find: /^@shyftlabs\/continuum-agent\/(workflow|handoff|persistence|smart-layer)$/,
        replacement: `${import.meta.dirname}/packages/agent/src/$1/index.ts`,
      },
      {
        find: /^@shyftlabs\/continuum-temporal\/types$/,
        replacement: `${import.meta.dirname}/packages/temporal/src/types/index.ts`,
      },
      {
        find: /^@shyftlabs\/continuum-([a-z0-9-]+)\/([a-z0-9-]+)$/,
        replacement: `${import.meta.dirname}/packages/$1/src/$2.ts`,
      },
    ],
  },
  test: {
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    // Property tests run hundreds of cases; 10s timed out on a loaded host (Phase 1 gate, Node 24).
    testTimeout: 30_000,
    setupFiles: existsSync(loadEnv) ? [`./${loadEnv}`] : [],
    pool: "forks",
    passWithNoTests: true,
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**"],
      exclude: ["packages/test-utils/**", "playground/**"],
      reporter: ["text", "html"],
      reportsDirectory: "coverage",
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: [
            "packages/*/test/unit/**/*.test.ts",
            "tests/cross/**/*.test.ts",
            "tests/docs/**/*.test.ts",
            "tests/lint/**/*.test.ts",
            "scripts/**/test/**/*.test.ts",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["packages/*/test/integration/**/*.test.ts"],
          maxWorkers: 1,
          fileParallelism: false,
          testTimeout: 60_000,
        },
      },
      {
        extends: true,
        test: {
          name: "e2e",
          include: ["tests/e2e/**/*.test.ts", "packages/*/test/e2e/**/*.test.ts"],
          maxWorkers: 1,
          fileParallelism: false,
          testTimeout: 120_000,
          retry: 0,
        },
      },
      {
        extends: true,
        test: {
          name: "conformance",
          include: ["conformance/runners/ts/**/*.test.ts", "conformance/interop/**/*.test.ts"],
        },
      },
      {
        // Temporal time-skipping server (downloaded on first run) and worker bundles; Node only.
        extends: true,
        test: {
          name: "temporal",
          include: ["packages/*/test/temporal/**/*.test.ts"],
          maxWorkers: 1,
          fileParallelism: false,
          testTimeout: 60_000,
        },
      },
      {
        // Never part of the default `pnpm test`.
        extends: true,
        test: { name: "playground", include: ["playground/*/test/**/*.test.ts"] },
      },
    ],
  },
});
