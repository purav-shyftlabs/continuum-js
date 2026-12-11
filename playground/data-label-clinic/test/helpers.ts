// TS-only: shared helpers for the clinic tests (Python's `_load` and the served-listing reads).
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { vi } from "vitest";

export const CLINIC_DIR: string = dirname(dirname(fileURLToPath(import.meta.url)));

const importers = {
  config: () => import("../src/config.ts"),
  agent: () => import("../src/agent.ts"),
  server: () => import("../src/server.ts"),
  pharmacy: () => import("../src/pharmacy-server.ts"),
  review: () => import("../src/review.ts"),
  tools: () => import("@shyftlabs/continuum-tools"),
};
type Importers = typeof importers;
type Loaded<K extends keyof Importers> = Awaited<ReturnType<Importers[K]>>;

/**
 * Python's `_load`: a FRESH import of clinic modules, after setting `env` (restored after the test
 * by vitest's unstubEnvs). Env-derived defaults are read at import, as in Python; `tools` is the
 * @shyftlabs/continuum-tools instance the fresh modules use, for `instanceof` checks.
 */
export async function load<K extends keyof Importers>(
  names: K[],
  env: Record<string, string | undefined> = {},
): Promise<{ [P in K]: Loaded<P> }> {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  vi.resetModules();
  const out = {} as { [P in K]: Loaded<P> };
  for (const name of names) out[name] = (await importers[name]()) as Loaded<typeof name>;
  return out;
}

/** What a client fetching tools/list from `server` receives (the same source the client reads). */
export async function servedTools(
  server: Server,
): Promise<Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }>> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    return (await client.listTools()).tools as never;
  } finally {
    await client.close();
    await server.close();
  }
}

/** The page a browser receives with no System One backend configured. */
export const pageSource = (): string => readFileSync(`${CLINIC_DIR}/public/index.html`, "utf8");

export const source = (file: string): string => readFileSync(`${CLINIC_DIR}/${file}`, "utf8");
