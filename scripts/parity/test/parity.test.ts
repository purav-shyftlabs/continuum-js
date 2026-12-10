// TS-only: self-test of the parity tooling (spec 08 §3.4).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkParity, globToRegExp, type ParityException } from "../check.ts";
import { mapEntries, parseHeader, toNodeId } from "../collect-ts.ts";

const ident = fc.stringMatching(/^[a-z][a-z0-9_]{0,12}$/);
const pyFile = fc
  .tuple(fc.array(ident, { minLength: 1, maxLength: 3 }), ident)
  .map(([dirs, stem]) => `tests/${dirs.join("/")}/test_${stem}.py`);
// pytest parametrised ids: free text in brackets, including glob and regex metacharacters.
const paramId = fc.stringMatching(/^[\w.*?+()$^|{}-]{1,12}$/);
const testName = fc
  .tuple(ident, fc.option(paramId, { nil: undefined }))
  .map(([fn, p]) => (p === undefined ? `test_${fn}` : `test_${fn}[${p}]`));
const className = ident.map((s) => `Test${s}`);
const sha = fc.stringMatching(/^[0-9a-f]{7,40}$/);

const pending = (file: string, owner = "01-WP1"): ParityException => ({
  node: `${file}::*`,
  kind: "pending",
  reason: "not ported yet",
  owner,
});

describe("parity tooling", () => {
  it("parses the Ported from header and rejects other first lines", () => {
    fc.assert(
      fc.property(pyFile, sha, fc.string(), (file, s, other) => {
        expect(parseHeader(`// Ported from ${file} @ continuum 2.1.0 (${s})`)).toBe(file);
        fc.pre(!other.startsWith("// Ported from "));
        expect(parseHeader(other)).toBeUndefined();
      }),
    );
  });

  it("matches class, module-level and parametrised ids to the pytest node id", () => {
    fc.assert(
      fc.property(pyFile, fc.option(className, { nil: undefined }), testName, (file, cls, name) => {
        const stem = file.split("/").pop()?.replace(/\.py$/, "") ?? "";
        const vitestName = cls ? `${cls} > ${name}` : `${stem} > ${name}`;
        const node = cls ? `${file}::${cls}::${name}` : `${file}::${name}`;
        expect(toNodeId(file, vitestName)).toBe(node);

        const ts = mapEntries(
          [{ name: vitestName, file: "/r/packages/x/test/unit/a.test.ts" }],
          () => `// Ported from ${file} @ continuum 2.1.0 (fa2f7de)`,
          "/r",
        );
        const result = checkParity({ python: [node], ts, exceptions: [], wpStatus: {} });
        expect(result.errors).toEqual([]);
        expect(result.map).toEqual([
          { python: node, ts: `packages/x/test/unit/a.test.ts > ${vitestName}`, status: "ported" },
        ]);
      }),
    );
  });

  it("treats pytest brackets and metacharacters literally in exception globs", () => {
    fc.assert(
      fc.property(pyFile, testName, paramId, (file, name, p) => {
        expect(globToRegExp(`${file}::*`).test(`${file}::${name}`)).toBe(true);
        expect(globToRegExp(`${file}::x[${p}]`).test(`${file}::x[${p}]`)).toBe(true);
        expect(globToRegExp(`${file}::x[${p}]`).test(`${file}::x${p}`)).toBe(false);
      }),
    );
  });

  it("fails on a fake unmapped node and passes once every node is covered", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(pyFile, { minLength: 1, maxLength: 5 }),
        testName,
        pyFile,
        (files, name, fake) => {
          fc.pre(!files.includes(fake));
          const python = files.map((f) => `${f}::${name}`);
          const exceptions = files.map((f) => pending(f));
          const ts = { nodes: [], headerless: [] };
          expect(checkParity({ python, ts, exceptions, wpStatus: {} }).errors).toEqual([]);

          const fakeNode = `${fake}::${name}`;
          const { errors, map } = checkParity({
            python: [...python, fakeNode],
            ts,
            exceptions,
            wpStatus: {},
          });
          expect(errors).toEqual([`unmapped Python node (no TS test, no exception): ${fakeNode}`]);
          expect(map.at(-1)).toEqual({ python: fakeNode, ts: null, status: "unmapped" });
        },
      ),
    );
  });

  it("fails on a pending entry whose WP is done and on a headerless TS file", () => {
    fc.assert(
      fc.property(pyFile, testName, ident, (file, name, tsName) => {
        const python = [`${file}::${name}`];
        const ts = mapEntries([{ name: tsName, file: `/r/${tsName}.test.ts` }], () => "", "/r");
        const { errors } = checkParity({
          python,
          ts,
          exceptions: [pending(file, "02-WP3")],
          wpStatus: { "02-WP3": "done" },
        });
        expect(errors).toEqual([
          `pending entry "${file}::*": owner 02-WP3 is done in wp-status.yaml`,
          `TS test file lacks the "// Ported from" header: ${tsName}.test.ts`,
        ]);
        const exempt = checkParity({
          python,
          ts,
          exceptions: [],
          wpStatus: {},
          tsOnly: ["*.test.ts"],
        });
        expect(exempt.errors).toEqual([
          `unmapped Python node (no TS test, no exception): ${file}::${name}`,
        ]);
      }),
    );
  });

  it("prefers a non-pending exception over the file's pending glob", () => {
    fc.assert(
      fc.property(pyFile, testName, (file, name) => {
        const node = `${file}::${name}`;
        const exceptions: ParityException[] = [
          pending(file),
          { node, kind: "py-only", reason: "r", owner: "01-WP1" },
        ];
        const ts = { nodes: [], headerless: [] };
        const { map, rows } = checkParity({ python: [node], ts, exceptions, wpStatus: {} });
        expect(map[0]?.status).toBe("py-only");
        expect(rows[0]).toMatchObject({ python: 1, exceptions: 1, pending: 0 });
      }),
    );
  });
});
