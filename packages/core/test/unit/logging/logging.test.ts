// TS-only: logging facade, formatters and Langfuse handler (spec 03 section 5.3 logging-format).
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearLogContext,
  clearLoggers,
  DevelopmentFormatter,
  getChildLogger,
  getLogContext,
  getLogger,
  getLoggerCount,
  JSONFormatter,
  LangfuseHandler,
  LEVELS,
  LogContext,
  LogRecord,
  loggerForModule,
  logOpts,
  pyJsonDumps,
  type StreamHandler,
  setLangfuseProviderLookup,
  setLogContext,
  setupLogging,
} from "../../../src/index.js";
import { overrideSettings } from "../settings/override.js";

const segment = fc.stringMatching(/^[a-z_]{1,8}$/);
const dotted = fc.array(segment, { minLength: 1, maxLength: 3 }).map((s) => s.join("."));
const level = fc.constantFrom(
  LEVELS.DEBUG,
  LEVELS.INFO,
  LEVELS.WARNING,
  LEVELS.ERROR,
  LEVELS.CRITICAL,
);
const levelName = fc.constantFrom("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL");

const root = getLogger("continuum");
let saved: { handlers: typeof root.handlers; level: number } | null = null;
afterEach(() => {
  if (saved) {
    root.handlers.splice(0, root.handlers.length, ...saved.handlers);
    root.setLevel(saved.level);
    saved = null;
  }
  setLangfuseProviderLookup(null);
});

function captured(options: Parameters<typeof setupLogging>[0]): () => string[] {
  saved = { handlers: [...root.handlers], level: root.level };
  setupLogging(options);
  const out: string[] = [];
  (root.handlers[0] as StreamHandler).stream = { write: (s) => out.push(s) };
  return () => out.join("").split("\n").filter(Boolean);
}

describe("getLogger", () => {
  it("prefixes names outside continuum and caches one logger per name", () => {
    fc.assert(
      fc.property(dotted, (name) => {
        const full = name.startsWith("continuum") ? name : `continuum.${name}`;
        expect(getLogger(name).name).toBe(full);
        expect(getLogger(name)).toBe(getLogger(full));
        expect(getChildLogger(full, "x").name).toBe(`${full}.x`);
        expect(loggerForModule(name).name).toBe(full);
        expect(loggerForModule(`continuum.${name}`).name).toBe(`continuum.${name}`);
      }),
    );
    expect(getLogger().name).toBe("continuum");
  });

  it("clearLoggers empties the cache but getLogger returns the same logger after", () => {
    fc.assert(
      fc.property(fc.uniqueArray(dotted, { minLength: 1, maxLength: 5 }), (names) => {
        clearLoggers();
        const before = names.map((n) => getLogger(n));
        expect(getLoggerCount()).toBe(new Set(before.map((l) => l.name)).size);
        expect(clearLoggers()).toBe(getLoggerCount() + new Set(before.map((l) => l.name)).size);
        expect(getLoggerCount()).toBe(0);
        for (const [i, n] of names.entries()) expect(getLogger(n)).toBe(before[i]);
      }),
    );
  });

  it("children inherit the root level and reach its handlers once", () => {
    fc.assert(
      fc.property(dotted, levelName, level, fc.string(), (name, min, at, msg) => {
        const lines = captured({ level: min, jsonFormat: true, enableLangfuseHandler: false });
        getLogger(name).log(at, "%s", msg);
        expect(lines().length).toBe(at >= LEVELS[min as keyof typeof LEVELS] ? 1 : 0);
      }),
      { numRuns: 50 },
    );
  });

  it("an unknown level name means INFO; json defaults on in production and staging", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z]{1,6}$/),
        fc.constantFrom("production", "staging", "development", "test"),
        (lvl, environment) => {
          overrideSettings({ environment, logLevel: "WARNING" });
          captured({ level: `x${lvl}` });
          expect(root.level).toBe(LEVELS.INFO);
          setupLogging({});
          expect(root.level).toBe(LEVELS.WARNING);
          const json = root.handlers[0]?.formatter instanceof JSONFormatter;
          expect(json).toBe(environment === "production" || environment === "staging");
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("setupLogging level", () => {
  it("accepts Python's level aliases (WARN, FATAL, NOTSET) in any case", () => {
    const aliases = { WARN: 30, FATAL: 50, ...LEVELS } as Record<string, number>;
    fc.assert(
      fc.property(fc.constantFrom(...Object.keys(aliases)), fc.array(fc.boolean()), (name, up) => {
        const cased = [...name].map((c, i) => (up[i] ? c : c.toLowerCase())).join("");
        captured({ level: cased, enableLangfuseHandler: false });
        expect(root.level).toBe(aliases[name]);
      }),
      { numRuns: 30 },
    );
  });
});

describe("LOG_CALLSITE", () => {
  it("fills module, funcName and lineno from the caller only when set to 1", () => {
    fc.assert(
      fc.property(fc.constantFrom("1", "0", ""), dotted, (flag, name) => {
        vi.stubEnv("LOG_CALLSITE", flag);
        const records: LogRecord[] = [];
        const logger = getLogger(name);
        const h = { level: 0, handle: (r: LogRecord) => records.push(r) };
        logger.handlers.push(h as never);
        logger.setLevel(LEVELS.DEBUG);
        function callerFn(): number {
          const line = Number(/:(\d+):\d+\)?$/m.exec(new Error().stack?.split("\n")[1] ?? "")?.[1]);
          logger.info("x"); // same line + 1
          return line + 1;
        }
        const line = callerFn();
        logger.handlers.pop();
        const r = records[0] as LogRecord;
        if (flag === "1") {
          expect([r.module, r.funcName, r.lineno]).toEqual(["logging.test", "callerFn", line]);
        } else {
          expect([r.module, r.funcName, r.lineno]).toEqual([
            logger.name.split(".").at(-1),
            null,
            null,
          ]);
        }
      }),
      { numRuns: 20 },
    );
  });
});

describe("JSONFormatter", () => {
  it("emits Python's keys in order, context, extra_data, exception, environment", () => {
    overrideSettings({ logPromptContent: true });
    fc.assert(
      fc.property(
        dotted,
        fc.string(),
        fc.option(fc.stringMatching(/^[a-z0-9-]{1,12}$/), { nil: undefined }),
        fc.dictionary(fc.stringMatching(/^x_[a-z]{1,6}$/), fc.jsonValue()),
        fc.boolean(),
        fc.string(),
        (name, msg, traceId, extraData, withErr, environment) => {
          overrideSettings({ environment });
          const excInfo = withErr ? new RangeError(msg) : undefined;
          const record = new LogRecord({
            name: `continuum.${name}`,
            level: LEVELS.WARNING,
            msg: "%s",
            args: [msg],
            excInfo,
            extra: { extra_data: extraData },
          });
          const line = new LogContext({ traceId: traceId ?? null }).run(() =>
            new JSONFormatter().format(record),
          );
          const data = JSON.parse(line) as Record<string, unknown>;
          expect(Object.keys(data)).toEqual([
            "timestamp",
            "level",
            "logger",
            "message",
            "module",
            "function",
            "line",
            ...(traceId ? ["trace_id"] : []),
            ...Object.keys(extraData),
            ...(withErr ? ["exception"] : []),
            "environment",
          ]);
          expect(data.message).toBe(msg);
          expect(data.module).toBe(name.split(".").at(-1));
          expect(data.environment).toBe(environment);
          expect(data.timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{6})?\+00:00$/);
          if (withErr) expect(data.exception).toMatchObject({ type: "RangeError", message: msg });
          // Python json.dumps spacing and ASCII escaping
          expect(line).toBe(pyJsonDumps(data));
        },
      ),
    );
  });
});

describe("DevelopmentFormatter", () => {
  it("renders `time LEVEL name [trace=..., user=...] - message`", () => {
    overrideSettings({ logPromptContent: true });
    fc.assert(
      fc.property(
        dotted,
        level,
        fc.string(),
        fc.stringMatching(/^[a-z0-9]{1,16}$/),
        (name, lvl, msg, trace) => {
          const record = new LogRecord({
            name: `continuum.${name}`,
            level: lvl,
            msg: "%s",
            args: [msg],
          });
          const line = new LogContext({ traceId: trace, userId: "u" }).run(() =>
            new DevelopmentFormatter().format(record),
          );
          const color = DevelopmentFormatter.COLORS[record.levelname];
          expect(line).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d /);
          expect(line.slice(20)).toBe(
            `${color}${record.levelname.padEnd(8)}\x1b[0m continuum.${name} [trace=${trace.slice(0, 8)}, user=u] - ${msg}`,
          );
        },
      ),
    );
  });
});

describe("LangfuseHandler", () => {
  it("sends ERROR+ as an event on the current trace with Python's metadata", () => {
    overrideSettings({ environment: "prod" });
    fc.assert(
      fc.property(
        fc.constantFrom(LEVELS.ERROR, LEVELS.CRITICAL),
        fc.string(),
        fc.stringMatching(/^[a-z0-9]{1,12}$/),
        (lvl, msg, trace) => {
          const event = vi.fn();
          setLangfuseProviderLookup(() => ({
            isEnabled: true,
            client: { isEnabled: true, client: { event } },
          }));
          const err = new TypeError(msg);
          const record = new LogRecord({
            name: "continuum.x.y",
            level: lvl,
            msg: "%s",
            args: [msg],
            excInfo: err,
          });
          new LogContext({ traceId: trace }).run(() => new LangfuseHandler().handle(record));
          expect(event).toHaveBeenCalledWith({
            traceId: trace,
            name: `log.${record.levelname.toLowerCase()}`,
            input: { message: msg },
            metadata: {
              logger: "continuum.x.y",
              module: "y",
              function: null,
              line: null,
              level: record.levelname,
              environment: "prod",
              exception_type: "TypeError",
              exception_message: msg,
              trace_id: trace,
            },
            level: "ERROR",
          });
        },
      ),
    );
  });

  it("does nothing without a trace or a client, and never throws", () => {
    const event = vi.fn(() => {
      throw new Error("boom");
    });
    const record = new LogRecord({ name: "continuum.x", level: LEVELS.ERROR, msg: "m" });
    expect(() => new LangfuseHandler().handle(record)).not.toThrow(); // no lookup installed
    setLangfuseProviderLookup(() => ({
      isEnabled: true,
      client: { isEnabled: true, client: { event } },
    }));
    new LangfuseHandler().handle(record);
    expect(event).not.toHaveBeenCalled(); // no trace id
    expect(() =>
      new LogContext({ traceId: "t" }).run(() => new LangfuseHandler().handle(record)),
    ).not.toThrow();
  });
});

describe("log context", () => {
  it("LogContext.run scopes truthy values; set/clear mirror Python", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.option(fc.string(), { nil: null }),
        fc.option(fc.string(), { nil: null }),
        async (t, u) => {
          const outer = getLogContext();
          const inner = await new LogContext({ traceId: t, userId: u }).run(async () => {
            await Promise.resolve();
            return getLogContext();
          });
          expect(inner.trace_id).toBe(t || outer.trace_id);
          expect(inner.user_id).toBe(u || outer.user_id);
          expect(getLogContext()).toEqual(outer);
          const ctx = new LogContext({ traceId: t, userId: u }).enter();
          expect(getLogContext().trace_id).toBe(t || outer.trace_id);
          ctx.exit();
          expect(getLogContext()).toEqual(outer);
        },
      ),
    );
  });

  it("setLogContext ignores null and clearLogContext clears all", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (s, span) => {
        clearLogContext();
        setLogContext({ sessionId: s, spanId: span, userId: null });
        expect(getLogContext()).toEqual({
          trace_id: null,
          span_id: span,
          user_id: null,
          session_id: s,
        });
        clearLogContext();
        expect(getLogContext()).toEqual({
          trace_id: null,
          span_id: null,
          user_id: null,
          session_id: null,
        });
      }),
    );
  });
});

describe("OrchestratorLogger *WithContext", () => {
  it("puts `extra` into the line as extra_data, and only when non-empty", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.stringMatching(/^k_[a-z]{1,5}$/), fc.string()),
        fc.string(),
        (extra, msg) => {
          const lines = captured({
            level: "DEBUG",
            jsonFormat: true,
            enableLangfuseHandler: false,
          });
          getLogger("continuum.ctx").infoWithContext("%s", msg, logOpts({ extra }));
          const data = JSON.parse(lines()[0] as string) as Record<string, unknown>;
          expect(data.message).toBe(msg);
          for (const [k, v] of Object.entries(extra)) expect(data[k]).toBe(v);
        },
      ),
      { numRuns: 30 },
    );
  });
});
