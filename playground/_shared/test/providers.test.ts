// TS-only: every playground entry point loads _shared/providers.ts so the redis session and mem0
// memory providers are registered (Python registers its built-in providers on import).
import { readFileSync } from "node:fs";
import { listProviders as memoryProviders } from "@shyftlabs/continuum-memory";
import { listProviders as sessionProviders } from "@shyftlabs/continuum-session";
import { describe, expect, it } from "vitest";
import "../providers.ts";

// Python's `import continuum` registers both providers; TS needs the side-effect imports.
describe("playground provider registration", () => {
  it("registers the redis session provider and the mem0 memory provider", () => {
    expect(sessionProviders()).toContain("redis");
    expect(memoryProviders()).toContain("mem0");
  });

  // Each runnable entry point must load the providers (directly or through its register module).
  const entries = [
    "gateway-local-shop/src/register.ts",
    "gateway-multi-agent-shop/src/web.ts",
    "gateway-multi-agent-shop/src/cli.ts",
    "gateway-multi-agent-shop/scripts/headroom-multiagent.live.ts",
    "data-label-clinic/src/web.ts",
    "data-label-clinic/src/approval-temporal.ts",
    "data-label-clinic/scripts/hidden-char.live.ts",
    "data-label-clinic/scripts/memory-provenance.live.ts",
    "decision-trace-timetravel/src/web.ts",
    "temporal-leadflow/src/web.ts",
    "headroom-compression-incident-desk/src/register.ts",
  ];
  it.each(entries)("%s loads the providers", (entry) => {
    const src = readFileSync(new URL(`../../${entry}`, import.meta.url), "utf8");
    const direct =
      src.includes('"@shyftlabs/continuum-session-redis"') &&
      src.includes('"@shyftlabs/continuum-memory-mem0"');
    expect(direct || src.includes('"../../_shared/providers.ts"')).toBe(true);
  });
});
