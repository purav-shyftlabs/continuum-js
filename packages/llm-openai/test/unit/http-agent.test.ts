// TS-only: connection reuse for the OpenAI SDK clients (no Python counterpart; httpx pools itself).
import http from "node:http";
import https from "node:https";
import { describe, expect, it, vi } from "vitest";
import { GeminiProvider } from "../../src/gemini-provider.js";
import { sharedHttpAgent } from "../../src/openai-common.js";
import { OpenAIProvider } from "../../src/openai-provider.js";

type AgentWithOptions = { options: Record<string, unknown> };

/** Next.js's edge sandbox: `EdgeRuntime` is set and `process.getBuiltinModule` throws when called. */
async function inNextEdgeSandbox<T>(load: () => Promise<T>): Promise<T> {
  const g = globalThis as { EdgeRuntime?: string };
  const original = process.getBuiltinModule;
  g.EdgeRuntime = "edge-runtime";
  process.getBuiltinModule = (() => {
    throw new Error("A Node.js API is used (process.getBuiltinModule)");
  }) as typeof process.getBuiltinModule;
  vi.resetModules();
  try {
    return await load();
  } finally {
    process.getBuiltinModule = original;
    delete g.EdgeRuntime;
    vi.resetModules();
  }
}

describe("shared http agent", () => {
  it("is undefined, without throwing on load, in Next.js's edge sandbox", async () => {
    const mod = await inNextEdgeSandbox(() => import("../../src/openai-common.js"));
    expect(mod.sharedHttpAgent).toBeUndefined();
  });

  it("picks a keep-alive agent per protocol that gives each address 1 s to connect", () => {
    const secure = sharedHttpAgent?.(new URL("https://gateway.example/v1")) as https.Agent &
      AgentWithOptions;
    const plain = sharedHttpAgent?.(new URL("http://localhost:4000/v1")) as http.Agent &
      AgentWithOptions;
    expect(secure).toBeInstanceOf(https.Agent);
    expect(plain).toBeInstanceOf(http.Agent);
    expect(plain).not.toBeInstanceOf(https.Agent);
    for (const a of [secure, plain]) {
      expect(a.options.keepAlive).toBe(true);
      expect(a.options.autoSelectFamilyAttemptTimeout).toBe(1000);
    }
    // One agent per protocol for the whole process, so sockets are reused across calls.
    expect(sharedHttpAgent?.(new URL("https://other.example"))).toBe(secure);
  });

  it("is the same for every provider instance, so connections are reused across calls", () => {
    const clients = [
      new OpenAIProvider({ apiKey: "k" }).client,
      new OpenAIProvider({ apiKey: "k", apiBase: "http://localhost:4000/v1" }).client,
      new GeminiProvider({ apiKey: "k" }).client,
    ];
    for (const c of clients)
      expect((c as unknown as { httpAgent: unknown }).httpAgent).toBe(sharedHttpAgent);
  });

  it("reaches a plain http:// base URL (no ERR_INVALID_PROTOCOL)", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [] }));
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as { port: number };
    try {
      const client = new OpenAIProvider({ apiKey: "k", apiBase: `http://127.0.0.1:${port}/v1` })
        .client;
      const page = await client.models.list();
      expect(page.data).toEqual([]);
    } finally {
      server.close();
    }
  });
});
