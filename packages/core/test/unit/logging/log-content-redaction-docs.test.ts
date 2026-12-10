// Ported from tests/unit/test_log_content_redaction.py @ continuum 2.1.0 (fa2f7de)
//
// TestTheDocsMatchTheCode: the claims docs/installation.md makes about prompt-content logging must stay
// true. TS difference: ruff G004 in pyproject.toml is the Biome plugin tools/biome/no-template-in-log.grit
// in biome.json, and the .env.template is parsed with Node's own dotenv parser (`util.parseEnv`, the one
// behind the `process.loadEnvFile` the SDK uses). The src scan (test_no_f_string_...) is in
// log-content-redaction.test.ts.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import * as core from "../../../src/index.js";

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const doc = () => read("docs/installation.md");
const PLUGIN = "./tools/biome/no-template-in-log.grit";

interface BiomeConfig {
  files?: { includes?: string[] };
  overrides?: { includes?: string[]; plugins?: string[] }[];
}

/** A Biome include glob as a RegExp; a directory pattern also matches everything below it. */
function globRe(glob: string): RegExp {
  const body = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/|\*\*|\*/g, (m) => (m === "**/" ? "(.*/)?" : m === "**" ? ".*" : "[^/]*"));
  return new RegExp(`^${body}(/.*)?$`);
}

/** Every .ts file under packages/<p>/src, repo-relative. */
function srcFiles(): string[] {
  return readdirSync(join(ROOT, "packages")).flatMap((p) => {
    try {
      return readdirSync(join(ROOT, "packages", p, "src"), { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".ts"))
        .map((f) => `packages/${p}/src/${f.split("\\").join("/")}`);
    } catch {
      return [];
    }
  });
}

describe("TestTheDocsMatchTheCode", () => {
  it("test_it_documents_the_setting_that_exists", () => {
    expect(doc()).toContain("LOG_PROMPT_CONTENT");
    expect(core.SETTINGS_FIELDS).toHaveProperty("log_prompt_content");
  });

  it("test_it_names_both_wrappers_and_both_are_importable", () => {
    const text = doc();
    for (const name of ["logContent()", "logId()"]) {
      expect(text).toContain(name);
      expect(typeof (core as Record<string, unknown>)[name.slice(0, -2)]).toBe("function");
    }
  });

  it("test_it_does_not_still_promise_the_deleted_backstop", () => {
    expect(doc()).not.toContain("longer than 64 characters");
    expect(core).not.toHaveProperty("ARGUMENT_LIMIT");
  });

  it("test_the_G004_claim_is_true", () => {
    // The doc says the rule covers src/ with no exemption; an exemption added later would make that a lie.
    expect(doc()).toMatch(/no\s+exemption/);
    const biome = JSON.parse(read("biome.json")) as BiomeConfig;
    const pluginOverrides = (biome.overrides ?? []).filter((o) => o.plugins?.includes(PLUGIN));
    expect(pluginOverrides.length, "the no-template-in-log plugin is not selected").toBeGreaterThan(
      0,
    );

    const files = srcFiles();
    expect(files.length).toBeGreaterThan(0);
    const covered = (file: string, includes: string[] = ["**"]) => {
      const pos = includes.filter((g) => !g.startsWith("!"));
      const neg = includes.filter((g) => g.startsWith("!")).map((g) => g.slice(1));
      return pos.some((g) => globRe(g).test(file)) && !neg.some((g) => globRe(g).test(file));
    };
    const exempted = files.filter(
      (f) =>
        !covered(f, biome.files?.includes) || !pluginOverrides.some((o) => covered(f, o.includes)),
    );
    expect(exempted, "src/ carries an exemption from the plugin").toEqual([]);
    // An in-source suppression is an exemption too.
    const suppressed = files.filter((f) => /biome-ignore[^\n]*plugin/.test(read(f)));
    expect(suppressed).toEqual([]);
  });

  it("test_the_env_template_ships_it_off", () => {
    // Parsed with a real dotenv parser, not grep: `KEY= # ...` must read as the empty value.
    const values = parseEnv(read(".env.template"));
    expect(values, "LOG_PROMPT_CONTENT is not in .env.template").toHaveProperty(
      "LOG_PROMPT_CONTENT",
    );
    expect(values.LOG_PROMPT_CONTENT).toBe("false");
  });
});
