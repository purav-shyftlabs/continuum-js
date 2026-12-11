// Generated package layouts through tarballProblems: a complete tarball passes, and each defect a
// release must not ship (a missing required or referenced file, a test/source/env file, a wrong version,
// a leftover workspace: range) is reported.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { referencedFiles, tarballProblems } from "../check-tarballs.ts";

const seg = fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/);
const version = fc
  .tuple(fc.nat(9), fc.nat(9), fc.nat(9), fc.nat(5))
  .map(([a, b, c, n]) => `${a}.${b}.${c}-alpha.${n}`);
const layout = fc.record({
  version,
  subpaths: fc.uniqueArray(seg, { maxLength: 4 }),
  dep: seg,
  bin: fc.boolean(),
});

function pkgOf(l: { version: string; subpaths: string[]; dep: string; bin: boolean }) {
  const entry = (p: string) => ({
    import: { types: `./dist/${p}index.d.ts`, default: `./dist/${p}index.js` },
    require: { types: `./dist/${p}index.d.cts`, default: `./dist/${p}index.cjs` },
  });
  return {
    name: "@shyftlabs/continuum-x",
    version: l.version,
    exports: Object.fromEntries([
      [".", entry("")],
      ...l.subpaths.map((s) => [`./${s}`, entry(`${s}/`)]),
    ]),
    main: "./dist/index.cjs",
    types: "./dist/index.d.ts",
    ...(l.bin ? { bin: { x: "dist/bin.js" } } : {}),
    dependencies: { [`@shyftlabs/continuum-${l.dep}`]: l.version },
  };
}

const complete = (pkg: Record<string, unknown>) => [
  "package.json",
  "LICENSE",
  "NOTICE",
  "README.md",
  ...referencedFiles(pkg),
];

describe("tarballProblems", () => {
  it("passes a complete tarball", () => {
    fc.assert(
      fc.property(layout, (l) => {
        const pkg = pkgOf(l);
        expect(tarballProblems(complete(pkg), pkg, l.version)).toEqual([]);
      }),
    );
  });

  it("reports every defect", () => {
    fc.assert(
      fc.property(
        layout,
        fc.constantFrom("src/a.ts", "test/unit/a.test.ts", "dist/a.test.js", ".env", ".env.local"),
        fc.nat(),
        (l, extra, i) => {
          const pkg = pkgOf(l);
          const files = complete(pkg);
          const dropped = files[1 + (i % (files.length - 1))] as string; // keep package.json
          const got = tarballProblems(
            [...files.filter((f) => f !== dropped), extra],
            { ...pkg, dependencies: { [`@shyftlabs/continuum-${l.dep}`]: "workspace:*" } },
            `${l.version}.1`,
          );
          expect(got).toContain(`missing ${dropped}`);
          expect(got).toContain(`should not ship ${extra}`);
          expect(got.some((p) => p.startsWith("version "))).toBe(true);
          expect(got.some((p) => p.includes("workspace:*"))).toBe(true);
        },
      ),
    );
  });
});
