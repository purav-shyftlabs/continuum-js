// TS-only: generated-data invariants for pinning and the function server (04-WP2). Byte parity with
// Python (pin files, catalogue and diff text) is checked by conformance/fixtures/tools.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLogger, printf, pyJsonDumps, pyRepr } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  approveTools,
  diffCatalogs,
  FunctionTool,
  findIdenticalCatalog,
  functionTool,
  loadPins,
  MCPServerFunction,
  type MCPTool,
  pySplitlines,
  renameServer,
  type ServerPins,
  savePins,
  shlexQuote,
  snapshotToolDigests,
} from "../../src/index.js";

const RUNS = { numRuns: 40 };
const dir = mkdtempSync(join(tmpdir(), "pinning-props-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const pinPath = () => join(dir, `p${n++}`, "pins.json");

const HIDDEN = ["​", "‮", "\u{E0041}", "﻿"];
const name = fc.oneof(fc.string({ unit: "grapheme", maxLength: 6 }), fc.constant("__proto__"));
const text = fc.string({ unit: "grapheme", maxLength: 20 });
const tool = fc.record({
  name,
  description: fc.option(text, { nil: null }),
  inputSchema: fc.dictionary(
    fc.string({ maxLength: 4 }),
    fc.oneof(text, fc.integer(), fc.boolean()),
  ),
});
const catalogue = fc.uniqueArray(tool, { selector: (t) => t.name, maxLength: 4 });
const pinsArb = fc.dictionary(
  name,
  catalogue.map((tools) => snapshotToolDigests("s", tools as MCPTool[])),
  { maxKeys: 3 },
);

describe("pin file", () => {
  it("savePins then loadPins returns what was saved", () => {
    fc.assert(
      fc.property(pinsArb, (pins) => {
        const path = pinPath();
        savePins(path, pins);
        expect(loadPins(path)).toEqual(pins);
      }),
      RUNS,
    );
  });

  it("approving everything leaves no difference and keeps other servers", () => {
    fc.assert(
      fc.property(pinsArb, name, catalogue, (existing, server, tools) => {
        const path = pinPath();
        savePins(path, existing);
        const current = snapshotToolDigests(server, tools as MCPTool[]);
        approveTools(path, server, current);
        const after = loadPins(path);
        expect(diffCatalogs(after[server] ?? {}, current)).toEqual([]);
        for (const [other, entry] of Object.entries(existing)) {
          if (other !== server) expect(after[other]).toEqual(entry);
        }
      }),
      RUNS,
    );
  });

  it("renameServer moves the entry verbatim and refuses collisions", () => {
    fc.assert(
      fc.property(pinsArb, name, (pins, newName) => {
        const old = Object.keys(pins)[0];
        fc.pre(old !== undefined);
        const path = pinPath();
        savePins(path, pins);
        if (newName === old || Object.hasOwn(pins, newName)) {
          expect(() => renameServer(path, old as string, newName)).toThrow();
          expect(loadPins(path)).toEqual(pins);
          return;
        }
        const count = renameServer(path, old as string, newName);
        const after = loadPins(path);
        expect(count).toBe(Object.keys(pins[old as string] ?? {}).length);
        expect(after[newName]).toEqual(pins[old as string]);
        expect(Object.hasOwn(after, old as string)).toBe(false);
      }),
      RUNS,
    );
  });
});

describe("diff", () => {
  it("a catalogue never differs from itself; differences name exactly the changed tools", () => {
    fc.assert(
      fc.property(catalogue, catalogue, (a, b) => {
        const before = snapshotToolDigests("s", a as MCPTool[]);
        const after = snapshotToolDigests("s", b as MCPTool[]);
        expect(diffCatalogs(before, before)).toEqual([]);
        const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
          (k) => before[k]?.raw !== after[k]?.raw,
        );
        expect(
          diffCatalogs(before, after)
            .map((d) => d.name)
            .sort(),
        ).toEqual(changed.sort());
      }),
      RUNS,
    );
  });

  it("hiddenCharDelta counts the invisible characters added to the description", () => {
    fc.assert(
      fc.property(text, fc.array(fc.constantFrom(...HIDDEN), { maxLength: 5 }), (desc, added) => {
        const clean = desc.replace(/[​‮﻿]|\u{E0041}/gu, "");
        const before = snapshotToolDigests("s", [
          { name: "t", description: clean, inputSchema: {} },
        ]);
        const after = snapshotToolDigests("s", [
          { name: "t", description: clean + added.join(""), inputSchema: {} },
        ]);
        const diff = diffCatalogs(before, after)[0];
        expect(diff?.hiddenCharDelta ?? 0).toBe(added.length);
      }),
      RUNS,
    );
  });

  it("findIdenticalCatalog matches only an exact raw catalogue under another name", () => {
    fc.assert(
      fc.property(catalogue, fc.boolean(), (tools, tamper) => {
        const entry = snapshotToolDigests("old", tools as MCPTool[]);
        const raw = Object.fromEntries(
          Object.entries(entry).map(([k, v]) => [k, v.raw as string]),
        ) as Record<string, string>;
        const first = Object.keys(raw)[0];
        if (tamper && first !== undefined) raw[first] = "0".repeat(64);
        const pins: Record<string, ServerPins> = { old: entry };
        const expected = tamper && first !== undefined ? null : "old";
        expect(findIdenticalCatalog(pins, raw, { exclude: "new" })).toBe(expected);
        expect(findIdenticalCatalog(pins, raw, { exclude: "old" })).toBeNull();
      }),
      RUNS,
    );
  });
});

describe("python string helpers", () => {
  it("pySplitlines splits on every line boundary and drops one trailing empty line", () => {
    const unit = fc.constantFrom("a", "é", "😀", " ", "\t", "\u{E0041}", "\x1f");
    const line = fc.string({ unit, maxLength: 5 });
    const sep = fc.constantFrom("\n", "\r\n", "\r", "\v", "\f", "\x1c", "\x85", "\u2028");
    // "\r" then an empty line then "\n" joins to one "\r\n" boundary, so that split is ambiguous.
    const lines = fc
      .array(fc.tuple(line, sep), { minLength: 1, maxLength: 5 })
      .filter((parts) =>
        parts.every(
          ([, s], i) => !(s === "\r" && parts[i + 1]?.[0] === "" && parts[i + 1]?.[1] === "\n"),
        ),
      );
    fc.assert(
      fc.property(lines, (parts) => {
        const joined = parts.map(([l, s]) => l + s).join("");
        expect(pySplitlines(joined)).toEqual(parts.map(([l]) => l));
      }),
      RUNS,
    );
  });

  it("shlexQuote leaves safe words alone and single-quotes everything else", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 10 }), (s) => {
        const q = shlexQuote(s);
        if (s !== "" && /^[\w@%+=:,./-]+$/.test(s)) expect(q).toBe(s);
        else expect(q.replaceAll(`'"'"'`, "'").slice(1, -1)).toBe(s);
      }),
      RUNS,
    );
  });
});

describe("MCPServerFunction", () => {
  const json = fc.jsonValue().filter((v) => typeof v !== "string");

  it("a non-string result is sent as Python json.dumps; a throw becomes the isError envelope", async () => {
    await fc.assert(
      fc.asyncProperty(json, text, fc.boolean(), async (value, message, fail) => {
        const fn = () => {
          if (fail) throw new RangeError(message);
          return value;
        };
        const server = new MCPServerFunction("s", [new FunctionTool({ name: "t", fn })]);
        const result = await server.callTool("t", null);
        const out = result.content[0]?.text;
        expect(result.isError).toBe(fail);
        expect(out).toBe(
          fail ? pyJsonDumps({ error: message, error_type: "RangeError" }) : pyJsonDumps(value),
        );
      }),
      RUNS,
    );
  });

  it("rejects duplicate tool names and keeps registration order", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom("a", "b", "c", "d"), { maxLength: 5 }),
        async (names) => {
          const tools = names.map((nm) => new FunctionTool({ name: nm, fn: () => nm }));
          if (new Set(names).size !== names.length) {
            expect(() => new MCPServerFunction("s", tools)).toThrow(
              expect.objectContaining({ name: "ValueError" }),
            );
            return;
          }
          const listed = await new MCPServerFunction("s", tools).listTools();
          expect(listed.map((t) => t.name)).toEqual(names);
        },
      ),
      RUNS,
    );
  });
});

describe("review-fix invariants", () => {
  it("the unsupported-version warning reprs the version once, as Python's %r", () => {
    const spy = vi
      .spyOn(getLogger("continuum.tools.pinning"), "warning")
      .mockImplementation(() => {});
    try {
      const versions = fc.oneof(
        fc.integer().filter((v) => v !== 1),
        fc.string(),
        fc.constant(null),
        fc.constant(undefined),
      );
      fc.assert(
        fc.property(versions, (version) => {
          spy.mockClear();
          const path = pinPath();
          mkdirSync(join(path, ".."), { recursive: true });
          writeFileSync(path, JSON.stringify({ version, servers: {} }));
          expect(loadPins(path)).toEqual({});
          const [fmt, ...args] = spy.mock.calls[0] as [string, ...unknown[]];
          expect(printf(fmt, args)).toContain(
            `unsupported format version ${pyRepr(version ?? null)} (`,
          );
        }),
        RUNS,
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("a zod v4 schema (carries _zod) is refused instead of left unvalidated", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (def) => {
        const v4 = { _zod: { def }, _def: def };
        expect(() => functionTool(() => 1, { name: "t", schema: v4 })).toThrow(
          "zod v4 is not supported; import from 'zod/v3' or pass a JSON Schema",
        );
        expect(() => new MCPServerFunction("s", [{ fn: () => 1, inputSchema: v4 }])).toThrow(
          TypeError,
        );
      }),
      RUNS,
    );
  });

  it("a non-tool item names its Python type in the TypeError", () => {
    const items = fc.oneof(
      fc.integer().map((v) => [v, "int"] as const),
      fc.double({ noInteger: true, noNaN: true }).map((v) => [v, "float"] as const),
      fc.string().map((v) => [v, "str"] as const),
      fc.boolean().map((v) => [v, "bool"] as const),
      fc.array(fc.integer()).map((v) => [v, "list"] as const),
      fc.constant([null, "NoneType"] as const),
    );
    fc.assert(
      fc.property(items, ([item, name]) => {
        // biome-ignore lint/suspicious/noExplicitAny: deliberately wrong input
        expect(() => new MCPServerFunction("s", [item as any])).toThrow(
          `Expected FunctionTool, callable, or dict — got ${name}`,
        );
      }),
      RUNS,
    );
  });
});
