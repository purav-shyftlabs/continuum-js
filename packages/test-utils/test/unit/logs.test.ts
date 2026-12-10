import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { logOpts, pyRepr } from "../../../core/src/index.js";
import { assertClean, CANARY, captureLogs, captureStdio } from "../../src/logs.js";
import { getLogger, LEVELS } from "../../src/pending.js";

const root = getLogger("continuum");
const before = { handlers: [...root.handlers], level: root.level };
const level = fc.constantFrom(
  LEVELS.DEBUG,
  LEVELS.INFO,
  LEVELS.WARNING,
  LEVELS.ERROR,
  LEVELS.CRITICAL,
);
const child = fc.stringMatching(/^[a-z]{1,8}(\.[a-z]{1,8}){0,2}$/).map((s) => `continuum.${s}`);
const record = fc.record({
  logger: child,
  level,
  message: fc.string(),
  extra: fc.option(fc.dictionary(fc.stringMatching(/^[a-z_]{1,8}$/), fc.jsonValue()), {
    nil: undefined,
  }),
});

describe("captureLogs", () => {
  it.for(fc.sample(fc.tuple(level, fc.array(record, { maxLength: 20 })), 30))(
    "captures records at or above the level from child loggers",
    ([min, records]) => {
      const logs = captureLogs({ level: min });
      // Silence the console handler: only the capture is under test.
      for (const h of before.handlers) h.addFilter(() => false);
      try {
        for (const r of records) {
          getLogger(r.logger).log(r.level, "%s", r.message, logOpts({ extra: r.extra ?? {} }));
        }
      } finally {
        for (const h of before.handlers) h.filters.pop();
      }
      const kept = records.filter((r) => r.level >= min);
      expect(logs.records.map((r) => r.getMessage())).toEqual(kept.map((r) => r.message));
      const expected = kept.flatMap((r) => [
        r.message,
        ...Object.entries(r.extra ?? {}).map(([k, v]) => `extra[${k}]=${pyRepr(v)}`),
      ]);
      expect(logs.text()).toEqual(expected);
    },
  );

  it("restored the root logger after each test", () => {
    expect(root.handlers).toEqual(before.handlers);
    expect(root.level).toBe(before.level);
  });
});

describe("assertClean", () => {
  it("throws iff nothing was logged or a line holds the canary", () => {
    fc.assert(
      fc.property(fc.array(fc.string()), fc.boolean(), fc.string(), (lines, leak, path) => {
        const rendered = leak
          ? [...lines, `x ${CANARY} y`]
          : lines.filter((l) => !l.includes(CANARY));
        const bad = rendered.length === 0 || leak;
        if (bad) expect(() => assertClean(rendered, path)).toThrow(path);
        else expect(() => assertClean(rendered, path)).not.toThrow();
      }),
    );
  });
});

describe("captureStdio", () => {
  it.for(fc.sample(fc.tuple(fc.array(fc.string()), fc.array(fc.string())), 20))(
    "collects stdout and stderr writes without printing them",
    ([outs, errs]) => {
      const io = captureStdio();
      for (const s of outs) process.stdout.write(s);
      for (const s of errs) process.stderr.write(new TextEncoder().encode(s));
      expect(io.out()).toBe(outs.join(""));
      expect(io.err()).toBe(errs.join(""));
    },
  );
});
