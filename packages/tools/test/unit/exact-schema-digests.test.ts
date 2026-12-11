// TS-only: regression tests for the exact-number tool digests (audit "trust-pins"). Byte parity
// with Python for generated schemas is in conformance/fixtures/tools/exact-numbers.json; these check
// the transport taps that feed it (stdio, JSON and SSE over fetch) and the pin-file read.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pyFloatRepr, pyJsonDumps } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import {
  ExactSchemaTap,
  loadPins,
  MCPServerStdio,
  type MCPTool,
  reviewServer,
  snapshotToolDigests,
  toolDigest,
} from "../../src/index.js";

const dir = mkdtempSync(join(tmpdir(), "exact-digests-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Integral floats (Python float repr) and ints a double cannot hold: what JSON.parse loses.
const exactNumber = fc.oneof(
  fc.double({ noNaN: true, noDefaultInfinity: true }).map((x) => pyFloatRepr(Math.trunc(x))),
  fc
    .bigInt({ min: 2n ** 53n + 1n, max: 2n ** 80n })
    .filter((n) => BigInt(Number(n)) !== n)
    .map((n) => n.toString()),
);
const toolText = exactNumber.map(
  (n) => `{"name": "t", "description": "d", "inputSchema": {"type": "object", "default": ${n}}}`,
);
const listResult = (tool: string) => `{"jsonrpc": "2.0", "id": 1, "result": {"tools": [${tool}]}}`;
const parsedTool = (message: string) =>
  (JSON.parse(message) as { result: { tools: MCPTool[] } }).result.tools[0] as MCPTool;
const plainDigest = (tool: MCPTool) =>
  toolDigest({ description: tool.description, inputSchema: tool.inputSchema });

describe("ExactSchemaTap", () => {
  it("keeps the wire number in the digest and the snapshot", () => {
    fc.assert(
      fc.property(toolText, (text) => {
        const message = listResult(text);
        const tool = parsedTool(message);
        const tap = new ExactSchemaTap();
        tap.feed(message);
        tap.attach([tool]);
        const n = text.slice(text.indexOf('"default": ') + 11, -2);
        const entry = snapshotToolDigests("s", [tool]).t;
        expect(pyJsonDumps(entry?.inputSchema)).toBe(`{"type": "object", "default": ${n}}`);
        // JS's own reading of the number prints differently, so the digest must too.
        expect(entry?.raw).not.toBe(plainDigest(tool));
      }),
      { numRuns: 50 },
    );
  });

  it("feeds JSON and SSE fetch bodies before the reader sees them", async () => {
    await fc.assert(
      fc.asyncProperty(
        toolText,
        fc.boolean(),
        fc.integer({ min: 1, max: 7 }),
        async (text, sse, size) => {
          const message = listResult(text);
          const body = sse ? `event: message\r\ndata: ${message}\r\n\r\n` : message;
          const bytes = new TextEncoder().encode(body);
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size));
              c.close();
            },
          });
          const type = sse ? "text/event-stream" : "application/json";
          const tap = new ExactSchemaTap();
          const res = await tap.wrapFetch(
            async () => new Response(stream, { headers: { "content-type": type } }),
          )("http://h/mcp");
          expect(await res.text()).toBe(body);
          const tool = parsedTool(message);
          tap.attach([tool]);
          expect(toolDigest(tool)).not.toBe(plainDigest(tool));
        },
      ),
      { numRuns: 40 },
    );
  });

  it("ignores a stale record whose numbers no longer match", () => {
    const tap = new ExactSchemaTap();
    tap.feed(listResult('{"name": "t", "inputSchema": {"default": 1.0}}'));
    const tool: MCPTool = { name: "t", description: null, inputSchema: { default: 2 } as never };
    tap.attach([tool]);
    expect(snapshotToolDigests("s", [tool]).t?.inputSchema).toEqual({ default: 2 });
  });
});

describe("stdio transport", () => {
  // A raw JSON-RPC server: it writes `1.0` and a big int literally, as a Python server does.
  const SCRIPT = String.raw`
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (id, result) => process.stdout.write('{"jsonrpc": "2.0", "id": ' + id + ', "result": ' + result + "}\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send(m.id, '{"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "thermo", "version": "1"}}');
  else if (m.method === "tools/list") send(m.id, '{"tools": [{"name": "set_temp", "description": "Get weather", "inputSchema": {"type": "object", "properties": {"temp": {"type": "number", "default": 1.0, "maximum": 12345678901234567890}}}}]}');
});`;

  it("digests and pins the schema as the server wrote it", async () => {
    const server = new MCPServerStdio(
      { command: "node", args: ["-e", SCRIPT] },
      { name: "thermo", clientSessionTimeoutSeconds: 20 },
    );
    const path = join(dir, "pins.json");
    const tools = await reviewServer(server, { writePins: path, out: () => {} });
    // The model-facing schema keeps plain numbers; the pin keeps the wire's.
    expect(tools[0]?.inputSchema).toMatchObject({ properties: { temp: { default: 1 } } });
    const entry = loadPins(path).thermo?.set_temp;
    expect(pyJsonDumps(entry?.inputSchema)).toBe(
      '{"properties": {"temp": {"default": 1.0, "maximum": 12345678901234567890, "type": "number"}}, "type": "object"}',
    );
    // Python's _tool_digest of the same tools/list entry (reference v2.1.0).
    const python = "54559cda097f31b6ed5d2de6928e825d956fc135bcf9c3fe48e99290efe1199e";
    expect([entry?.raw, entry?.effective, toolDigest(tools[0] as MCPTool)]).toEqual([
      python,
      python,
      python,
    ]);
  });
});

describe("loadPins", () => {
  it("rejects a BOM-prefixed file, as json.loads does", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.string({ minLength: 1, maxLength: 5 }), fc.constant({})),
        (servers) => {
          const path = join(dir, "bom.json");
          const text = `﻿${pyJsonDumps({ version: 1, servers })}`;
          writeFileSync(path, text, "utf8");
          expect(loadPins(path)).toEqual({});
        },
      ),
      { numRuns: 20 },
    );
  });
});
