// tools conformance: the cases in fixtures/tools against @shyftlabs/continuum-tools (04-WP1 foundations,
// 04-WP2 pinning, 04-WP4 MCP content extraction).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLogger, PyDateTime, pyStr } from "@shyftlabs/continuum-core";
import {
  buildNamespacedToolName,
  cleanTool,
  diffCatalogs,
  ExactSchemaTap,
  extractMcpContent,
  formatCatalogDiff,
  formatToolCatalog,
  loadPins,
  type MCPTool,
  MCPToolArtifact,
  normalizeSchemaForLlm,
  pyModelDumpContent,
  sanitizeNameComponent,
  savePins,
  snapshotToolDigests,
  ToolContextState,
  toolDigest,
  validateArgumentsAgainstSchema,
} from "@shyftlabs/continuum-tools";
import { vi } from "vitest";
import { defineArea } from "./cases.js";

/** Rethrows with the Python class (`name`) as `pyName` and `str(e)` as the message. */
function raises<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw Object.assign(new Error(pyStr(e)), { pyName: (e as Error).name });
  }
}

type Op = [string, string, unknown, "session" | "run", boolean];

/** Runs `fn` with a fresh temp dir's `tool-pins.json` path, removing the dir afterwards. */
function withPinPath<T>(fn: (path: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "pins-"));
  try {
    return fn(join(dir, "tool-pins.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

defineArea("tools", {
  "tool-digest": (i) => {
    const tool = { name: "t", description: i.description, inputSchema: i.inputSchema };
    const cleaned = cleanTool(tool);
    return {
      raw: toolDigest(tool),
      effective: toolDigest(cleaned),
      cleaned: { description: cleaned.description, inputSchema: cleaned.inputSchema },
      unchanged: cleaned === tool,
    };
  },
  naming: (i) => {
    // Over-long tool names log a warning by design; keep the run quiet.
    const spy = vi.spyOn(getLogger("continuum.tools.util"), "warning").mockImplementation(() => {});
    try {
      return {
        sanitized: sanitizeNameComponent(i.server),
        key: buildNamespacedToolName(i.server, i.tool),
      };
    } finally {
      spy.mockRestore();
    }
  },
  "normalize-schema": (i) => raises(() => normalizeSchemaForLlm(i.schema, i.strict)),
  "validate-arguments": (i) =>
    raises(() => {
      validateArgumentsAgainstSchema(i.schema, i.arguments, { toolName: i.tool_name });
      return null;
    }),
  "artifact-to-dict": (i) => {
    const artifact = MCPToolArtifact.fromDict(i);
    if (!(artifact.timestamp instanceof PyDateTime))
      throw new Error("timestamp is not a PyDateTime");
    return {
      to_dict: artifact.toDict(),
      has_widget: artifact.hasWidget(),
      widget_template: artifact.getWidgetTemplate(),
    };
  },
  "context-state": (i) => {
    const state = new ToolContextState();
    for (const op of i.ops as Op[]) state.set(...op);
    const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
    const out: Record<string, unknown> = {
      to_dict: clone(state.toDict()),
      prompt: state.toPromptContext(),
      prompt_excluding: state.toPromptContext(new Set(i.exclude as string[])),
      is_empty: state.isEmpty(),
    };
    out.from_dict_to_dict = clone(ToolContextState.fromDict(clone(state.toDict())).toDict());
    state.clearRunScoped();
    out.after_clear_run = clone(state.toDict());
    return out;
  },
  "pin-file": (i) =>
    withPinPath((path) => {
      const servers = i.servers as Record<string, MCPTool[]>;
      const pins = Object.fromEntries(
        Object.entries(servers).map(([name, tools]) => [name, snapshotToolDigests(name, tools)]),
      );
      savePins(path, pins);
      return { pins, file: readFileSync(path, "utf8"), loaded: loadPins(path) };
    }),
  "load-pins": (i) =>
    withPinPath((path) => {
      writeFileSync(path, i.text, "utf8");
      const spy = vi
        .spyOn(getLogger("continuum.tools.pinning"), "warning")
        .mockImplementation(() => {});
      try {
        return { pins: loadPins(path), warned: spy.mock.calls.length > 0 };
      } finally {
        spy.mockRestore();
      }
    }),
  "exact-numbers": (i) =>
    withPinPath((path) => {
      // The wire path: the SDK parses with JSON.parse, the tap re-reads the same text exactly.
      const message = `{"jsonrpc": "2.0", "id": 1, "result": {"tools": [${i.tool_text}]}}`;
      const tools = (JSON.parse(message) as { result: { tools: MCPTool[] } }).result.tools;
      const tap = new ExactSchemaTap();
      tap.feed(message);
      tap.attach(tools);
      const tool = tools[0] as MCPTool;
      savePins(path, { thermo: snapshotToolDigests("thermo", [tool]) });
      const file = readFileSync(path, "utf8");
      if (i.bom) writeFileSync(path, `\ufeff${file}`, "utf8");
      const spy = vi
        .spyOn(getLogger("continuum.tools.pinning"), "warning")
        .mockImplementation(() => {});
      let loaded: ReturnType<typeof loadPins>;
      try {
        loaded = loadPins(path);
      } finally {
        spy.mockRestore();
      }
      savePins(path, loaded);
      return {
        raw: toolDigest(tool),
        effective: toolDigest(cleanTool(tool)),
        file,
        loaded_servers: Object.keys(loaded).sort(),
        resaved: readFileSync(path, "utf8"),
      };
    }),
  "catalog-review": (i) => {
    const diffs = diffCatalogs(
      snapshotToolDigests(i.server, i.approved),
      snapshotToolDigests(i.server, i.current),
    );
    return {
      catalog: formatToolCatalog(i.server, i.current),
      diffs: diffs.map((d) => [d.name, d.status, d.hiddenCharDelta]),
      diff_text: formatCatalogDiff(i.server, diffs, i.pin_path),
    };
  },
  "extract-mcp-content": (i) => ({
    text: extractMcpContent(i.items),
    dumped: (i.items as Record<string, unknown>[]).map(pyModelDumpContent),
  }),
});
