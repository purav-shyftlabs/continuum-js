// Ported from tests/unit/test_docs_agent_imports.py @ continuum 2.1.0 (fa2f7de)
//
// Every import docs/agent.md shows must work. The Python test regex-parses `from continuum… import …`;
// this one parses `import {…} from "shyftlabs-continuum-ts/…"` and checks each value name exists in the module
// namespace (type-only names are checked by the compiler in snippets.test.ts). Skipped until the
// page exists.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as agent from "@shyftlabs/continuum-agent";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ROOT } from "./snippet-check.ts";

const DOC = join(ROOT, "docs", "agent.md");

const IMPORT =
  /^\s*import\s+(type\s+)?\{([^}]*)\}\s*from\s*["'](shyftlabs-continuum-ts\/[^"']+)["']/gm;

/** `shyftlabs-continuum-ts/<pkg>[/<sub>]` re-exports `@shyftlabs/continuum-<pkg>[/<sub>]`. */
const internalModule = (spec: string): string =>
  spec.replace(/^shyftlabs-continuum-ts\//, "@shyftlabs/continuum-");

/** `[module, name]` for every value name a ts import in the page brings in. */
function documentedImports(text: string): [string, string][] {
  const found: [string, string][] = [];
  for (const m of text.matchAll(IMPORT)) {
    if (m[1]) continue; // `import type {…}`
    for (const raw of (m[2] as string).split(",")) {
      const name =
        raw
          .trim()
          .split(/\s+as\s+/)[0]
          ?.trim() ?? "";
      if (name && !name.startsWith("type ") && name !== "..." && name !== "…") {
        found.push([m[3] as string, name]);
      }
    }
  }
  return found;
}

describe("documentedImports", () => {
  it("returns the value names of every Continuum package import, not type-only ones", () => {
    const ident = fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,10}$/);
    const imp = fc.record({
      mod: fc.constantFrom(
        "shyftlabs-continuum-ts/agent",
        "shyftlabs-continuum-ts/session",
        "shyftlabs-continuum-ts/agent/workflow",
      ),
      names: fc.array(fc.record({ n: ident, type: fc.boolean(), alias: fc.boolean() }), {
        minLength: 1,
        maxLength: 4,
      }),
      typeOnly: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(imp, { maxLength: 5 }), (imps) => {
        const text = imps
          .map(({ mod, names, typeOnly }) => {
            const list = names.map(
              (x) => `${x.type ? "type " : ""}${x.n}${x.alias ? " as y" : ""}`,
            );
            return `import ${typeOnly ? "type " : ""}{\n  ${list.join(",\n  ")},\n} from "${mod}";`;
          })
          .join("\n\n");
        const expected = imps.flatMap(({ mod, names, typeOnly }) =>
          typeOnly ? [] : names.filter((x) => !x.type).map((x) => [mod, x.n]),
        );
        expect(documentedImports(text)).toEqual(expected);
      }),
    );
  });
});

describe.skipIf(!existsSync(DOC))("test_docs_agent_imports", () => {
  const imports = existsSync(DOC) ? documentedImports(readFileSync(DOC, "utf8")) : [];

  it("test_the_doc_has_imports_to_check", () => {
    // Guards the regex: a pattern that matched nothing would pass every test below.
    expect(imports.length).toBeGreaterThan(10);
  });

  for (const [module, name] of imports) {
    it(`test_documented_import_resolves[${module}-${name}]`, async () => {
      const ns = (await import(internalModule(module))) as Record<string, unknown>;
      expect(ns[name], `import { ${name} } from "${module}"`).toBeDefined();
    });
  }

  for (const name of ["create_debate_agent", "create_scatter_agent", "create_supervised_agent"]) {
    it(`test_every_workflow_factory_is_exported_beside_its_siblings[${name}]`, () => {
      const camel = name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      expect(typeof (agent as Record<string, unknown>)[camel]).toBe("function");
    });
  }
});
