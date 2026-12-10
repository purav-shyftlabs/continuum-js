// TS-only: transport smoke tests (stdio Node script, in-process streamable HTTP, list_changed over
// the SDK), retry/backoff and drain with fake timers, and generated-data invariants of the session
// server (spec 04 section 5, 04-WP3).
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MCPError,
  MCPServerStdio,
  MCPServerStreamableHttp,
  type MCPTool,
  reviewServer,
  ToolChangeEvent,
  ToolTrustConfig,
} from "../../src/index.js";
import { captureLogs, inMemoryServer, serve, tool, useTransport } from "./session-fakes.js";

const PACKAGE_DIR = fileURLToPath(new URL("../..", import.meta.url));

const http = (options: ConstructorParameters<typeof MCPServerStreamableHttp>[1] = {}) =>
  new MCPServerStreamableHttp(
    { url: "http://localhost:8888/mcp" },
    { cacheToolsList: false, name: "srv", ...options },
  );

const echoServer = (mcp: McpServer) =>
  mcp.registerTool("echo", { description: "Echo the input." }, async () => ({
    content: [{ type: "text", text: "pong" }],
  }));

describe("stdio transport", () => {
  // A tiny MCP server run by Node itself; cwd lets the inline module resolve the SDK.
  const SCRIPT = `
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
const mcp = new McpServer({ name: "stdio-smoke", version: "1.0.0" });
mcp.registerTool("echo", { description: "Echo." }, async () => ({ content: [{ type: "text", text: "pong" }] }));
await mcp.connect(new StdioServerTransport());
`;

  it("connects, lists, calls and cleans up a subprocess server", async () => {
    const server = new MCPServerStdio(
      { command: "node", args: ["--input-type=module", "-e", SCRIPT], cwd: PACKAGE_DIR },
      { name: "stdio-smoke", clientSessionTimeoutSeconds: 20 },
    );
    await server.connect();
    try {
      expect((await server.listTools()).map((t) => t.name)).toEqual(["echo"]);
      const result = await server.callTool("echo", {});
      expect(result.content).toEqual([{ type: "text", text: "pong" }]);
      expect(server.serverInitializeResult?.serverInfo).toMatchObject({ name: "stdio-smoke" });
    } finally {
      await server.cleanup();
    }
    expect(server.session).toBeNull();
  });

  it("rejects an encoding the SDK transport cannot speak", () => {
    expect(() => new MCPServerStdio({ command: "node", encoding: "latin-1" })).toThrow(/utf-8/);
  });
});

describe("streamable HTTP transport", () => {
  let httpServer: Server | null = null;
  afterEach(async () => {
    // Keep-alive sockets would hold close() open (Deno waits for them).
    httpServer?.closeAllConnections();
    await new Promise((r) => httpServer?.close(r) ?? r(undefined));
    httpServer = null;
  });

  async function listen(): Promise<{ url: string; deletes: () => number }> {
    const mcp = new McpServer({ name: "http-smoke", version: "1.0.0" });
    echoServer(mcp);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
    await mcp.connect(transport);
    let deletes = 0;
    httpServer = createServer((req, res) => {
      if (req.method === "DELETE") deletes += 1;
      void transport.handleRequest(req, res);
    });
    await new Promise<void>((r) => httpServer?.listen(0, "127.0.0.1", r));
    const { port } = httpServer.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/mcp`, deletes: () => deletes };
  }

  it("connects to an in-process server on an ephemeral port and terminates on close", async () => {
    const { url, deletes } = await listen();
    const server = new MCPServerStreamableHttp({ url }, { name: "http-smoke" });
    await server.connect();
    expect((await server.listTools()).map((t) => t.name)).toEqual(["echo"]);
    expect((await server.callTool("echo", null)).content).toEqual([{ type: "text", text: "pong" }]);
    await server.cleanup();
    expect(deletes()).toBe(1);
    expect(server.session).toBeNull();
  });

  it("a refused connection becomes MCPConnectionError and leaves no session", async () => {
    // A port that was just free: nothing listens there, so the connection is refused.
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const { port } = probe.address() as AddressInfo;
    await new Promise((r) => probe.close(r));
    const server = new MCPServerStreamableHttp(
      { url: `http://127.0.0.1:${port}/mcp` },
      { name: "x" },
    );
    await expect(server.connect()).rejects.toMatchObject({ name: "MCPConnectionError" });
    expect(server.session).toBeNull();
  });
});

describe("notifications/tools/list_changed over the SDK", () => {
  it("a tool registered mid-session invalidates the cache and the next fetch sees it", async () => {
    const { mcp, transport } = await inMemoryServer(echoServer);
    const server = http({ cacheToolsList: true });
    useTransport(server, transport);
    await server.connect();
    expect((await server.listTools()).map((t) => t.name)).toEqual(["echo"]);
    expect(server.cacheDirty).toBe(false);

    mcp.registerTool("late", { description: "Late." }, async () => ({ content: [] }));
    await vi.waitFor(() => expect(server.cacheDirty).toBe(true));
    expect((await server.listTools()).map((t) => t.name)).toEqual(["echo", "late"]);
    await server.cleanup();
  });

  it("reviewServer opens and closes a session server it was handed unconnected", async () => {
    const { transport } = await inMemoryServer(echoServer);
    const server = http();
    useTransport(server, transport);
    const out: string[] = [];
    const reviewed = await reviewServer(server, { out: (t) => out.push(t) });
    expect(reviewed.map((t) => t.name)).toEqual(["echo"]);
    expect(out.join("\n")).toContain("echo");
    expect(server.session).toBeNull();
  });
});

const transient = () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });

describe("retries with exponential backoff (fake timers)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries transient failures, sleeping base * 2 ** (attempt - 1) seconds", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 0, max: 5 }),
        fc.constantFrom(0.5, 1, 2),
        async (maxRetry, failures, base) => {
          vi.useFakeTimers();
          const server = http({ maxRetryAttempts: maxRetry, retryBackoffSecondsBase: base });
          const session = serve(server, [tool("a", "A.")]);
          let left = failures;
          session.listTools.mockImplementation(async () => {
            if (left-- > 0) throw transient();
            return { tools: [tool("a", "A.")] };
          });
          const start = Date.now();
          const outcome = server.listTools().then(
            () => "ok",
            () => "failed",
          );
          await vi.runAllTimersAsync();
          const retries = Math.min(failures, maxRetry);
          expect(await outcome).toBe(failures <= maxRetry ? "ok" : "failed");
          expect(session.listTools).toHaveBeenCalledTimes(retries + 1);
          expect(Date.now() - start).toBe(base * 1000 * (2 ** retries - 1));
          vi.useRealTimers();
        },
      ),
      { numRuns: 25 },
    );
  });

  it("does not retry a permanent error", async () => {
    const server = http({ maxRetryAttempts: 3 });
    const session = serve(server, []);
    session.callTool.mockRejectedValue(new RangeError("bad argument"));
    await expect(server.callTool("a", {})).rejects.toBeInstanceOf(RangeError);
    expect(session.callTool).toHaveBeenCalledTimes(1);
  });

  it("-1 retries until the server recovers", async () => {
    vi.useFakeTimers();
    const server = http({ maxRetryAttempts: -1, retryBackoffSecondsBase: 0.01 });
    const session = serve(server, []);
    let left = 8;
    session.callTool.mockImplementation(async () => {
      if (left-- > 0) throw transient();
      return { content: [] };
    });
    const call = server.callTool("a", {});
    await vi.runAllTimersAsync();
    await expect(call).resolves.toEqual({ content: [] });
    expect(session.callTool).toHaveBeenCalledTimes(9);
  });
});

describe("cleanup drains in-flight calls", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for every in-flight call before closing", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (n) => {
        const server = http();
        const session = serve(server, []);
        const releases: (() => void)[] = [];
        session.callTool.mockImplementation(
          () => new Promise((r) => releases.push(() => r({ content: [] }))),
        );
        const calls = Array.from({ length: n }, (_, i) => server.callTool(`t${i}`, {}));
        let closed = false;
        const cleanup = server.cleanup().then(() => {
          closed = true;
        });
        await Promise.resolve();
        for (const release of releases.slice(0, -1)) release();
        await new Promise((r) => setTimeout(r, 0));
        expect(closed).toBe(false);
        releases.at(-1)?.();
        await Promise.all([...calls, cleanup]);
        expect(closed).toBe(true);
        expect(server.session).toBeNull();
      }),
      { numRuns: 10 },
    );
  });

  it("gives up after 30 s with a warning naming the calls still active", async () => {
    vi.useFakeTimers();
    const server = http();
    const session = serve(server, []);
    session.callTool.mockImplementation(() => new Promise(() => {}));
    void server.callTool("stuck", {});
    const logs = captureLogs(["continuum.tools.mcp"]);
    const cleanup = server.cleanup();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(logs.warnings()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await cleanup;
    expect(logs.warnings()).toEqual([
      "MCP cleanup: timed out waiting for in-flight calls to drain on server 'srv' (1 still active)",
    ]);
    expect(server.session).toBeNull();
  });

  it("is idempotent, and a second cleanup returns at once", async () => {
    const { transport } = await inMemoryServer(echoServer);
    const server = http();
    useTransport(server, transport);
    await server.connect();
    const close = vi.spyOn(
      server as unknown as { closeClient(c: unknown): Promise<void> },
      "closeClient",
    );
    await Promise.all([server.cleanup(), server.cleanup()]);
    await server.cleanup();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("generated-data invariants", () => {
  const names = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9_]{0,8}$/), { maxLength: 6 });

  it("the tripwire event is exactly the set difference of two catalogues", async () => {
    const catalogue = fc.dictionary(
      fc.stringMatching(/^[a-z]{1,6}$/),
      fc.string({ maxLength: 12 }),
      {
        maxKeys: 6,
      },
    );
    await fc.assert(
      fc.asyncProperty(catalogue, catalogue, async (before, after) => {
        fc.pre(Object.keys(before).length > 0);
        const asTools = (c: Record<string, string>): MCPTool[] =>
          Object.entries(c).map(([n, d]) => tool(n, d));
        const seen: ToolChangeEvent[] = [];
        const server = http({
          trustConfig: new ToolTrustConfig({ onChange: (e) => seen.push(e) }),
        });
        serve(server, asTools(before));
        await server.listTools();
        serve(server, asTools(after));
        await server.listTools();

        const sort = (xs: string[]) => [...xs].sort();
        const b = Object.keys(before);
        const a = Object.keys(after);
        const expected = new ToolChangeEvent({
          serverName: "srv",
          changed: sort(a.filter((n) => b.includes(n) && before[n] !== after[n])),
          added: sort(a.filter((n) => !b.includes(n))),
          removed: sort(b.filter((n) => !a.includes(n))),
        });
        expect(seen.at(-1) ?? new ToolChangeEvent({ serverName: "srv" })).toEqual(expected);
      }),
      { numRuns: 60 },
    );
  });

  it("a static filter keeps allowed names minus blocked names, on cached tools too", async () => {
    await fc.assert(
      fc.asyncProperty(
        names,
        fc.option(names, { nil: undefined }),
        fc.option(names, { nil: undefined }),
        async (served, allowed, blocked) => {
          const filter = {
            ...(allowed && { allowedToolNames: allowed }),
            ...(blocked && { blockedToolNames: blocked }),
          };
          const server = http({ cacheToolsList: true, toolFilter: filter });
          serve(
            server,
            served.map((n) => tool(n, "D.")),
          );
          const expected = served.filter(
            (n) => (!allowed || allowed.includes(n)) && !blocked?.includes(n),
          );
          expect((await server.listTools()).map((t) => t.name)).toEqual(expected);
          expect((await server.listTools()).map((t) => t.name)).toEqual(expected);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("a JSON parse failure of any tool becomes MCPError naming server and tool", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 1, maxLength: 20 }), async (toolName) => {
        const server = http();
        const session = serve(server, []);
        session.callTool.mockRejectedValue(new SyntaxError("Unexpected token"));
        const error = await server.callTool(toolName, {}).catch((e: unknown) => e as MCPError);
        expect(error).toBeInstanceOf(MCPError);
        expect(error.message).toBe(
          `Invalid JSON response from MCP server 'srv' for tool '${toolName}': Unexpected token`,
        );
        expect(error.context).toMatchObject({ server_name: "srv", tool_name: toolName });
      }),
      { numRuns: 30 },
    );
  });

  it("every call before connect() names the missing connect", async () => {
    const server = http();
    for (const call of [
      () => server.listTools(),
      () => server.callTool("a", null),
      () => server.listPrompts(),
      () => server.getPrompt("p"),
      () => server.listResources(),
      () => server.readResource("x://y"),
    ]) {
      await expect(call()).rejects.toThrow(
        "Server not initialized. Make sure you call `connect()` first.",
      );
    }
  });
});
