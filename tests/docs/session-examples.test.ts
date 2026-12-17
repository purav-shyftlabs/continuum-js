// Ported from tests/unit/test_docs_session_examples.py @ continuum 2.1.0 (fa2f7de)
//
// The session docs must stay true. TestDocumentedFlows (running the documented flows) is ported in
// packages/session/test/unit/docs-session-examples.test.ts; this file checks the page texts:
// docs/session.md (signatures, ownership coverage) and docs/index.html (the landing-page samples,
// now TypeScript: "valid Python" becomes "parses as TypeScript"). docs/session.md checks skip until
// the page exists.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  bindPrincipal,
  MemorySessionProvider,
  SessionClient,
  SessionConfig,
} from "@shyftlabs/continuum-session";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ROOT } from "./snippet-check.ts";

const DOC = join(ROOT, "docs", "session.md");
const INDEX = join(ROOT, "docs", "index.html");
const SESSION_SRC = join(ROOT, "packages", "session", "src");

const doc = (): string => readFileSync(DOC, "utf8");
const page = (): string => readFileSync(INDEX, "utf8");

/** A client whose ownership posture is stated, not inherited from the environment. */
function client(requirePrincipal = false): SessionClient {
  const cfg = new SessionConfig({
    enabled: true,
    provider: "memory",
    hash_session_ids: false,
    require_principal: requirePrincipal,
  });
  return new SessionClient({
    sessionConfig: cfg,
    provider: new MemorySessionProvider(cfg),
  });
}

/** Parameter names of a SessionClient method, plus the keys of an `...Options` object parameter. */
function realParameters(method: string): Set<string> {
  const files = readdirSync(SESSION_SRC).filter((f) => f.endsWith(".ts"));
  const sources = files.map((f) =>
    ts.createSourceFile(
      f,
      readFileSync(join(SESSION_SRC, f), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    ),
  );
  const interfaces = new Map<string, string[]>();
  let params: ts.NodeArray<ts.ParameterDeclaration> | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node)) {
      interfaces.set(
        node.name.text,
        node.members.flatMap((m) => (m.name && ts.isIdentifier(m.name) ? [m.name.text] : [])),
      );
    }
    if (ts.isClassDeclaration(node) && node.name?.text === "SessionClient") {
      for (const m of node.members) {
        if (ts.isMethodDeclaration(m) && ts.isIdentifier(m.name) && m.name.text === method) {
          params = m.parameters;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const sf of sources) visit(sf);
  const names = new Set<string>();
  for (const p of params ?? []) {
    if (ts.isIdentifier(p.name)) names.add(p.name.text);
    const typeName = p.type && ts.isTypeReferenceNode(p.type) ? p.type.typeName.getText() : "";
    for (const key of interfaces.get(typeName) ?? []) names.add(key);
  }
  return names;
}

/** The rendered text of every `<pre>` sample on the landing page, highlighting stripped. */
function indexCodeBlocks(): string[] {
  return [...page().matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g)].map((m) => htmlText(m[1] as string));
}

function htmlText(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

const SESSIONS_IMPORT =
  'import { SessionClient, bindPrincipal } from "shyftlabs-continuum-ts/session";';

/** The landing page's Sessions sample (the block that starts with the SessionClient import). */
function indexSessionSample(): string {
  const block = indexCodeBlocks().find((b) => b.startsWith(SESSIONS_IMPORT));
  expect(block, "the Sessions code block is no longer where this test expects it").toBeDefined();
  return block as string;
}

/** Syntax errors of a TS text (the TS counterpart of Python's `ast.parse`). */
function syntaxErrors(code: string): string[] {
  const out = ts.transpileModule(code, {
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
  });
  return (out.diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "));
}

describe.skipIf(!existsSync(DOC))("TestDocumentedSignatures", () => {
  const methods: [string, string][] = [
    ["get_or_create_session", "getOrCreateSession"],
    ["add_message", "addMessage"],
    ["get_conversation_history", "getConversationHistory"],
    ["clear_session", "clearSession"],
    ["delete_session", "deleteSession"],
    ["get_session_metadata", "getSessionMetadata"],
  ];
  for (const [py, method] of methods) {
    it(`test_every_documented_parameter_exists[${py}]`, () => {
      const match = new RegExp(`\`${method}\\(([\\s\\S]*?)\\)\``).exec(doc());
      expect(match, `${method} is not documented in the API table`).not.toBeNull();
      const real = realParameters(method);
      const documented = (match?.[1] ?? "")
        .split(",")
        .map((p) => (p.split(/[=:]/)[0] ?? "").replace(/[{}?.\s]/g, ""))
        .filter((p) => p !== "");
      const unknown = documented.filter((p) => !real.has(p));
      expect(unknown, `docs/session.md documents parameters ${method} does not accept`).toEqual([]);
    });
  }
});

describe.skipIf(!existsSync(DOC))("TestTheDocCoversOwnership", () => {
  it("test_bind_principal_is_documented", () => {
    expect(doc()).toContain("bindPrincipal");
  });

  it("test_the_exception_is_listed", () => {
    expect(doc()).toContain("SessionOwnershipError");
  });

  it("test_the_settings_are_documented", () => {
    for (const v of [
      "SESSION_OWNERSHIP",
      "SESSION_REQUIRE_PRINCIPAL",
      "SESSION_HASH_IDS",
      "SESSION_ID_SECRET",
    ]) {
      expect(doc(), `${v} is not documented`).toContain(v);
    }
  });

  it("test_the_migration_path_is_documented", () => {
    // The breaking change is only survivable if the way down is written where a reader finds it.
    const text = doc();
    expect(text).toContain("audit");
    expect(text.replaceAll("REQUIRE_PRINCIPAL", "")).toMatch(/require_principal|requirePrincipal/);
  });
});

describe("TestLandingPageOwnershipSamples", () => {
  it("test_every_owned_session_sample_binds_a_principal", () => {
    // An owned session is one created with a user id (the second argument, not null).
    const owned = /getOrCreateSession\(\s*[^,()]*,\s*(?!null\b|undefined\b)[^\s,)]/;
    const offenders = indexCodeBlocks()
      .filter((b) => owned.test(b) && !b.includes("bindPrincipal"))
      .map((b) => (b.split("\n")[0] ?? "").slice(0, 60));
    expect(
      offenders,
      "docs/index.html samples create an owned session without a principal",
    ).toEqual([]);
  });

  it("test_every_sample_that_binds_one_is_valid_python", () => {
    // TS port: the samples are TypeScript, so they must parse as TypeScript.
    for (const block of indexCodeBlocks().filter((b) => b.includes("bindPrincipal"))) {
      expect(syntaxErrors(block), block.slice(0, 80)).toEqual([]);
    }
  });

  it("test_save_turn_carries_its_ownership_warning", () => {
    const text = page();
    const section = text.slice(
      text.indexOf('id="run-session-multi"'),
      text.indexOf('id="run-final"'),
    );
    expect(section).toContain("saveTurn");
    expect(section).toContain("SessionOwnershipError");
  });
});

describe("TestLandingPageSample", () => {
  it("test_it_is_valid_python", () => {
    expect(syntaxErrors(indexSessionSample())).toEqual([]);
  });

  it("test_it_binds_a_principal", () => {
    expect(indexSessionSample()).toContain("bindPrincipal");
  });

  it("test_it_documents_the_settings", () => {
    for (const v of ["SESSION_OWNERSHIP", "SESSION_HASH_IDS", "SESSION_ID_SECRET"]) {
      expect(page(), `${v} is not mentioned on the landing page`).toContain(v);
    }
  });
});

describe("TestLandingPageSampleRuns", () => {
  it("test_the_sample_executes", async () => {
    // Run the page's own code, not a paraphrase of it.
    const c = client();
    const source = indexSessionSample().replace(SESSIONS_IMPORT, "");
    const js = ts.transpileModule(`async function sample() {\n${source}\n}`, {
      compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2023 },
    }).outputText;
    // `new SessionClient()` in the sample must yield the test's client: a plain function returning
    // an object does that when called with `new`.
    const fakeClass = function SessionClient() {
      return c;
    };
    const run = new Function("SessionClient", "bindPrincipal", `${js}\nreturn sample();`);
    await expect(run(fakeClass, bindPrincipal)).resolves.toBeUndefined();
  });
});
