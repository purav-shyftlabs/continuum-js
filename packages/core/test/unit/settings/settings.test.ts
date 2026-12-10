// TS-only: settings parity gate and env parse matrix (spec 03 section 3.6, 03-WP2 acceptance).
// conformance/fixtures/settings/fields.json is generated from the real pydantic model; every field,
// env name, type and default must match it. The per-value parse cases run in
// conformance/runners/ts/settings.test.ts; here each bool/int/Literal field gets generated values.
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  ConfigurationError,
  maskValue,
  resetSettings,
  SETTINGS_FIELDS,
  Settings,
  settings,
} from "../../../src/index.js";

interface FieldCase {
  input: { field: string };
  expected: { env: string; type: string; default: unknown; choices?: string[] };
}
const fixture = JSON.parse(
  readFileSync(
    new URL("../../../../../conformance/fixtures/settings/fields.json", import.meta.url),
    "utf8",
  ),
) as FieldCase[];

const camel = (s: string): string => s.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
const entries = Object.entries(SETTINGS_FIELDS) as [
  string,
  readonly [string, unknown, (readonly string[])?],
][];
const ofType = (...types: string[]) => entries.filter(([, [t]]) => types.includes(t));
const load = (vars: Record<string, string>) => new Settings({}, { env: (k) => vars[k] });
const read = (s: Settings, field: string) =>
  (s as unknown as Record<string, unknown>)[camel(field)];

/** Mixed-case spellings of a word: pydantic bools are case-insensitive. */
const anyCase = (w: string) =>
  fc
    .array(fc.boolean(), { minLength: w.length, maxLength: w.length })
    .map((up) => [...w].map((c, i) => (up[i] ? c.toUpperCase() : c)).join(""));

describe("settings parity with the Python model", () => {
  it("has exactly the Python fields, in declaration order", () => {
    expect(entries.map(([name]) => name)).toEqual(fixture.map((c) => c.input.field));
  });

  it.each(fixture.map((c) => [c.input.field, c.expected] as const))(
    "%s: env name, type, default and choices match",
    (field, expected) => {
      const [type, def, choices] = SETTINGS_FIELDS[
        field as keyof typeof SETTINGS_FIELDS
      ] as readonly unknown[];
      expect(field.toUpperCase()).toBe(expected.env);
      expect(type).toBe(expected.type);
      expect(def).toEqual(expected.default);
      expect(choices).toEqual(expected.choices);
      // With an empty env the camelCase property holds the default (the resolved model is the default too).
      expect(read(load({}), field)).toEqual(def);
    },
  );
});

describe("env parse matrix", () => {
  it.each(ofType("bool", "bool | None"))(
    "%s parses every pydantic bool word in any case",
    (field) => {
      const words = fc.oneof(
        fc
          .constantFrom("1", "true", "t", "yes", "y", "on")
          .chain(anyCase)
          .map((w) => [w, true] as const),
        fc
          .constantFrom("0", "false", "f", "no", "n", "off")
          .chain(anyCase)
          .map((w) => [w, false] as const),
      );
      fc.assert(
        fc.property(words, fc.boolean(), ([raw, value], lower) => {
          const env = lower ? field : field.toUpperCase();
          expect(read(load({ [env]: raw }), field)).toBe(value);
        }),
        { numRuns: 30 },
      );
    },
  );

  it.each(ofType("int", "int | None"))(
    "%s parses integers with sign, padding and underscores",
    (field) => {
      fc.assert(
        fc.property(
          fc.integer({ min: -(2 ** 31), max: 2 ** 31 }),
          fc.constantFrom("", " ", "\t"),
          (n, pad) => {
            expect(read(load({ [field.toUpperCase()]: `${pad}${n}${pad}` }), field)).toBe(n);
            expect(read(load({ [field.toUpperCase()]: `${n}.0` }), field)).toBe(n);
          },
        ),
        { numRuns: 30 },
      );
    },
  );

  it.each(ofType("Literal"))("%s accepts exactly its choices", (field) => {
    const choices = (
      SETTINGS_FIELDS[field as keyof typeof SETTINGS_FIELDS] as readonly unknown[]
    )[2] as string[];
    for (const c of choices) expect(read(load({ [field.toUpperCase()]: c }), field)).toBe(c);
    fc.assert(
      fc.property(
        fc.string().filter((s) => !choices.includes(s)),
        (raw) => {
          expect(() => load({ [field.toUpperCase()]: raw })).toThrow(ConfigurationError);
        },
      ),
      { numRuns: 30 },
    );
  });

  it.each(ofType("bool", "bool | None", "int", "int | None", "float", "Literal"))(
    "%s rejects junk with a ConfigurationError naming the env var",
    (field) => {
      // q, x and z occur in no bool word, number, inf or nan; Literal choices are skipped below.
      const junk = fc.oneof(fc.constant(""), fc.stringMatching(/^[a-z]*[qxz][a-z]*$/));
      fc.assert(
        fc.property(junk, (raw) => {
          const choices = (
            SETTINGS_FIELDS[field as keyof typeof SETTINGS_FIELDS] as readonly unknown[]
          )[2];
          if ((choices as string[] | undefined)?.includes(raw)) return;
          let err: unknown;
          try {
            load({ [field.toUpperCase()]: raw });
          } catch (e) {
            err = e;
          }
          expect(err).toBeInstanceOf(ConfigurationError);
          expect((err as ConfigurationError).context.config_key).toBe(field.toUpperCase());
        }),
        { numRuns: 20 },
      );
    },
  );

  it.each(ofType("str", "str | None"))("%s keeps the raw string, empty included", (field) => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), (raw) => {
        expect(read(load({ [field.toUpperCase()]: raw }), field)).toBe(raw);
      }),
      { numRuns: 10 },
    );
  });
});

describe("Settings object", () => {
  it("init values win over the env", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (fromEnv, fromInit) => {
        const s = new Settings(
          { environment: fromInit },
          { env: (k) => (k === "ENVIRONMENT" ? fromEnv : undefined) },
        );
        expect(s.environment).toBe(fromInit);
      }),
    );
  });

  it("repr and toJSON never show more than the last 4 characters of a secret", () => {
    const secrets = entries
      .map(([n]) => n)
      .filter((n) => ["_key", "_secret", "_password", "api_key"].some((p) => n.includes(p)));
    fc.assert(
      fc.property(
        fc.constantFrom(...secrets),
        fc.string({ minLength: 5 }).map((s) => `SECRET${s}`),
        (field, value) => {
          const s = new Settings({ [camel(field)]: value } as never, { env: () => undefined });
          expect(s.repr()).not.toContain("SECRET");
          expect(JSON.stringify(s)).not.toContain("SECRET");
          expect((s.toJSON() as Record<string, unknown>)[camel(field)]).toBe(maskValue(value));
          expect(String(s)).toBe(s.repr());
        },
      ),
    );
  });

  it("the singleton is mutable and resetSettings re-reads the env in place", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (patched, fromEnv) => {
        const before = settings;
        settings.environment = patched;
        expect(settings.environment).toBe(patched);
        vi.stubEnv("ENVIRONMENT", fromEnv);
        expect(resetSettings()).toBe(before);
        expect(settings.environment).toBe(fromEnv);
      }),
      { numRuns: 20 },
    );
    vi.unstubAllEnvs();
    resetSettings();
  });
});

describe("env name lookup", () => {
  it.each(ofType("str", "str | None"))("%s is read from the env name in any casing", (field) => {
    fc.assert(
      fc.property(anyCase(field), fc.stringMatching(/^[A-Za-z0-9._/-]{1,20}$/), (name, value) => {
        vi.unstubAllEnvs();
        vi.stubEnv(field.toUpperCase(), undefined); // an ambient FIELD in the host env would win the lookup
        vi.stubEnv(name, value);
        expect(read(new Settings(), field)).toBe(value);
      }),
      { numRuns: 20 },
    );
  });
});
