// TS-only: spec 08 §5.6 lint. No string literal in packages/*/src may look like a version outside
// version.ts (the intent of Python's 0.2.1 hardcoded-version guard); VERSION comes from the build define.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
// x.y.z, but not part of a dotted quad such as an IP address ("127.0.0.1").
const VERSION = /(?<![\d.])\d+\.\d+\.\d+(?!\.?\d)/;

const LITERALS = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
]);

/** Every version-looking string literal in a TS source (comments are not literals). */
function versionLiterals(source: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (LITERALS.has(node.kind) && VERSION.test((node as ts.LiteralLikeNode).text)) {
      found.push((node as ts.LiteralLikeNode).text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true));
  return found;
}

function srcFiles(): string[] {
  const pkgs = join(ROOT, "packages");
  return readdirSync(pkgs).flatMap((p) => {
    try {
      return readdirSync(join(pkgs, p, "src"), { recursive: true, encoding: "utf8" })
        .filter((f) => /\.[cm]?tsx?$/.test(f) && !/(^|\/)version\.ts$/.test(f))
        .map((f) => join(pkgs, p, "src", f));
    } catch {
      return [];
    }
  });
}

describe("version literals", () => {
  it("no packages/*/src file outside version.ts has a version-looking string literal", () => {
    const files = srcFiles();
    expect(files.some((f) => f.endsWith("packages/core/src/index.ts"))).toBe(true);
    const hits = files.flatMap((f) => {
      const text = readFileSync(f, "utf8");
      // Only a file whose text holds a version can hold a version literal; parse just those.
      if (!VERSION.test(text)) return [];
      return versionLiterals(text).map((v) => `${relative(ROOT, f)}: "${v}"`);
    });
    expect(hits).toEqual([]);
  }, 60_000); // parses every package's src; slow on loaded runners

  it("flags versions in string and template literals, not in comments or dotted quads", () => {
    const part = fc.nat({ max: 999 });
    const word = fc.stringMatching(/^[a-z ]{0,10}$/);
    fc.assert(
      fc.property(part, part, part, part, word, (a, b, c, d, w) => {
        const v = `${a}.${b}.${c}`;
        expect(versionLiterals(`const x = "${w}${v}";`)).toEqual([`${w}${v}`]);
        expect(versionLiterals(`const x = \`v${v}-\${w}\`;`)).toHaveLength(1);
        expect(versionLiterals(`// ${v}\nconst x = 1;`)).toEqual([]);
        expect(versionLiterals(`const ip = "${v}.${d}";`)).toEqual([]);
      }),
    );
  });
});
