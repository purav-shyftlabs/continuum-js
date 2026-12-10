// The slice of Python `logging` that continuum uses (spec 03 section 2 row 4): records, a dotted
// logger hierarchy with level inheritance and propagation, handlers, filters and formatters.
// No settings import here, so config can log without a module cycle (Python's config.py does the
// same with a stdlib logger).
import { env } from "../compat/env.js";
import { printf } from "../compat/printf.js";
import { isPlainObject, pyStr } from "../compat/py-repr.js";

/** Python logging level numbers. */
export const LEVELS = {
  NOTSET: 0,
  DEBUG: 10,
  INFO: 20,
  WARNING: 30,
  ERROR: 40,
  CRITICAL: 50,
} as const;
export const ALIASES: Record<string, number> = { ...LEVELS, WARN: 30, FATAL: 50 };

/** Python `logging.getLevelName(n)`. */
export function getLevelName(level: number): string {
  const name = Object.entries(LEVELS).find(([, n]) => n === level)?.[0];
  return name ?? `Level ${level}`;
}

/** A level number, or a Python level name (`"INFO"`). */
export type Level = number | string;
const toLevel = (level: Level): number => {
  if (typeof level === "number") return level;
  const n = ALIASES[level];
  if (n === undefined) throw new RangeError(`Unknown level: ${pyStr(level)}`);
  return n;
};

/** Keyword arguments of a logging call: Python `extra=`, `exc_info=`, plus `extra_data`. */
export interface LogOptions {
  /** Extra record attributes (Python `extra=`); a third-party handler may serialise them. */
  extra?: Record<string, unknown>;
  /** Structured data the JSON formatter merges into the line (stored as `extra.extra_data`). */
  extraData?: Record<string, unknown>;
  /** The error to attach (Python `exc_info=True` inside an `except` block). */
  excInfo?: unknown;
}

/** A trailing `logOpts({...})` argument carries the keyword arguments of a logging call. */
export class LogOpts {
  constructor(readonly options: LogOptions) {}
}

/** `logger.info("msg %s", value, logOpts({ excInfo: err }))`. */
export function logOpts(options: LogOptions): LogOpts {
  return new LogOpts(options);
}

/** Options for `new LogRecord(...)`. */
export interface LogRecordInit {
  name: string;
  level: number;
  msg: unknown;
  args?: readonly unknown[] | Record<string, unknown>;
  excInfo?: unknown;
  extra?: Record<string, unknown>;
}

const MAPPING_SPEC = /%\(([^)]*)\)([sdirf])|%%/g;

/** One logging event (Python `logging.LogRecord`). */
export class LogRecord {
  name: string;
  levelno: number;
  levelname: string;
  msg: unknown;
  /** Positional args, or a mapping for `%(name)s` formats (Python unwraps a 1-tuple of a dict). */
  args: readonly unknown[] | Record<string, unknown>;
  excInfo: unknown;
  /** Extra attributes; `extra_data` is what the JSON formatter merges. */
  extra: Record<string, unknown>;
  /** Seconds since the epoch. */
  created: number;
  /** Last dotted segment of the logger name (JS has no cheap call-site module, spec 03 section 4.6). */
  module: string;
  funcName: string | null = null;
  lineno: number | null = null;

  constructor(init: LogRecordInit) {
    this.name = init.name;
    this.levelno = init.level;
    this.levelname = getLevelName(init.level);
    this.msg = init.msg;
    const args = init.args ?? [];
    const only = Array.isArray(args) && args.length === 1 ? args[0] : undefined;
    this.args = isPlainObject(only) && Object.keys(only).length > 0 ? only : args;
    this.excInfo = init.excInfo ?? null;
    this.extra = init.extra ?? {};
    this.created = Date.now() / 1000;
    this.module = init.name.slice(init.name.lastIndexOf(".") + 1);
  }

  /** `str(msg) % args`, the interpolation logging performs at format time. */
  getMessage(): string {
    const msg = pyStr(this.msg);
    const args = this.args;
    if (!Array.isArray(args)) {
      const map = args as Record<string, unknown>;
      return msg.replace(MAPPING_SPEC, (_m, key: string | undefined, conv: string) =>
        key === undefined ? "%" : printf(`%${conv}`, [map[key]]),
      );
    }
    return printf(msg, args);
  }
}

/** Python `logging.Filter`: an object with `filter(record)`, or a plain predicate. */
export type FilterLike = { filter(record: LogRecord): boolean } | ((record: LogRecord) => boolean);

class Filterer {
  readonly filters: FilterLike[] = [];

  addFilter(filter: FilterLike): void {
    if (!this.filters.includes(filter)) this.filters.push(filter);
  }

  removeFilter(filter: FilterLike): void {
    const i = this.filters.indexOf(filter);
    if (i >= 0) this.filters.splice(i, 1);
  }

  /** True when every filter lets the record through. */
  filter(record: LogRecord): boolean {
    return this.filters.every((f) => (typeof f === "function" ? f(record) : f.filter(record)));
  }
}

/** Python `logging.Formatter` with the default `%(message)s` format. */
export class Formatter {
  format(record: LogRecord): string {
    const message = record.getMessage();
    return record.excInfo ? `${message}\n${this.formatException(record.excInfo)}` : message;
  }

  /** The error's stack (Python renders the traceback). */
  formatException(excInfo: unknown): string {
    return excInfo instanceof Error ? (excInfo.stack ?? pyStr(excInfo)) : pyStr(excInfo);
  }
}

const defaultFormatter = new Formatter();

/** Python `logging.Handler`. */
export abstract class Handler extends Filterer {
  level: number;
  formatter: Formatter | null = null;

  constructor(level: Level = LEVELS.NOTSET) {
    super();
    this.level = toLevel(level);
  }

  setLevel(level: Level): void {
    this.level = toLevel(level);
  }

  setFormatter(formatter: Formatter | null): void {
    this.formatter = formatter;
  }

  format(record: LogRecord): string {
    return (this.formatter ?? defaultFormatter).format(record);
  }

  /** Runs the filters, then `emit`. Returns whether the record was emitted. */
  handle(record: LogRecord): boolean {
    const ok = this.filter(record);
    if (ok) this.emit(record);
    return ok;
  }

  abstract emit(record: LogRecord): void;
}

/** A writable text stream (`process.stdout`, a buffer in tests). */
export interface TextStream {
  write(text: string): unknown;
}

interface ProcessLike {
  process?: { stdout?: TextStream; stderr?: TextStream };
}

/** Writes to `process.stdout` at emit time, or `console.log` where there is no process. */
export const stdout: TextStream = {
  write(text) {
    const out = (globalThis as ProcessLike).process?.stdout;
    if (out) out.write(text);
    else console.log(text.replace(/\n$/, ""));
  },
};

/** Python `logging.StreamHandler`: one formatted line per record. */
export class StreamHandler extends Handler {
  stream: TextStream;

  constructor(stream: TextStream = stdout) {
    super();
    this.stream = stream;
  }

  emit(record: LogRecord): void {
    try {
      this.stream.write(`${this.format(record)}\n`);
    } catch (e) {
      // Python handleError: report and carry on, never raise into the caller.
      console.error("--- Logging error ---", e);
    }
  }
}

const registry = new Map<string, OrchestratorLogger>();

// One stack frame: V8 `at fn (file:line:col)` / `at file:line:col`, JSC and Gecko `fn@file:line:col`.
const FRAME = /^\s*(?:at (?:async )?(?:(.+?) \()?(.+?):(\d+):\d+\)?|(.*?)@(.+?):(\d+):\d+)$/;
const LOGGER_METHOD =
  /(?:^|\.)#?(?:log|debug|info|warning|error|critical|exception|logWithExtra|\w+WithContext)$/;
const frames = (stack: string | undefined): { fn: string; file: string; line: number }[] =>
  (stack ?? "").split("\n").flatMap((l) => {
    const m = FRAME.exec(l);
    if (!m) return [];
    return [{ fn: m[1] ?? m[4] ?? "", file: m[2] ?? m[5] ?? "", line: Number(m[3] ?? m[6]) }];
  });
const SELF_FILE = frames(new Error().stack)[0]?.file;

/** `LOG_CALLSITE=1` (TS only, spec 03 section 4.6): module, funcName and lineno from the stack. */
function applyCallsite(record: LogRecord): void {
  const site = frames(new Error().stack).find(
    (f) => !(f.file === SELF_FILE && (LOGGER_METHOD.test(f.fn) || f.fn === "applyCallsite")),
  );
  if (!site) return;
  record.module = (site.file.split(/[\\/]/).at(-1) ?? "")
    .replace(/[?#].*$/, "")
    .replace(/\.[^.]*$/, "");
  record.funcName = site.fn.replace(/^.*\./, "") || "<module>";
  record.lineno = site.line;
}

const ARGS_OPTS = (args: unknown[]): [unknown[], LogOptions] => {
  const last = args.at(-1);
  return last instanceof LogOpts ? [args.slice(0, -1), last.options] : [args, {}];
};

/**
 * Enhanced logger with structured logging support (Python `OrchestratorLogger`, a
 * `logging.Logger`). Call API: `logger.info(msg, ...args)` with an optional trailing `logOpts()`.
 */
export class OrchestratorLogger extends Filterer {
  readonly name: string;
  /** NOTSET (0) inherits from the nearest ancestor that sets a level. */
  level: number;
  readonly handlers: Handler[] = [];
  propagate = true;
  disabled = false;

  constructor(name: string, level: Level = LEVELS.NOTSET) {
    super();
    this.name = name;
    this.level = toLevel(level);
  }

  /** The nearest existing dotted ancestor, else the root logger. */
  get parent(): OrchestratorLogger | null {
    if (this === root) return null;
    for (let n = this.name; n.includes("."); ) {
      n = n.slice(0, n.lastIndexOf("."));
      const p = registry.get(n);
      if (p) return p;
    }
    return root;
  }

  setLevel(level: Level): void {
    this.level = toLevel(level);
  }

  getEffectiveLevel(): number {
    for (let l: OrchestratorLogger | null = this; l; l = l.parent) if (l.level) return l.level;
    return LEVELS.NOTSET;
  }

  isEnabledFor(level: number): boolean {
    return !this.disabled && level >= this.getEffectiveLevel();
  }

  addHandler(handler: Handler): void {
    if (!this.handlers.includes(handler)) this.handlers.push(handler);
  }

  removeHandler(handler: Handler): void {
    const i = this.handlers.indexOf(handler);
    if (i >= 0) this.handlers.splice(i, 1);
  }

  hasHandlers(): boolean {
    for (let l: OrchestratorLogger | null = this; l; l = l.propagate ? l.parent : null) {
      if (l.handlers.length > 0) return true;
    }
    return false;
  }

  log(level: Level, msg: unknown, ...args: unknown[]): void {
    const n = toLevel(level);
    if (!this.isEnabledFor(n)) return;
    const [rest, o] = ARGS_OPTS(args);
    const extra = { ...o.extra };
    if (o.extraData) extra.extra_data = o.extraData;
    const record = new LogRecord({
      name: this.name,
      level: n,
      msg,
      args: rest,
      excInfo: o.excInfo,
      extra,
    });
    if (env("LOG_CALLSITE") === "1") applyCallsite(record);
    this.handle(record);
  }

  debug(msg: unknown, ...args: unknown[]): void {
    this.log(LEVELS.DEBUG, msg, ...args);
  }
  info(msg: unknown, ...args: unknown[]): void {
    this.log(LEVELS.INFO, msg, ...args);
  }
  warning(msg: unknown, ...args: unknown[]): void {
    this.log(LEVELS.WARNING, msg, ...args);
  }
  error(msg: unknown, ...args: unknown[]): void {
    this.log(LEVELS.ERROR, msg, ...args);
  }
  critical(msg: unknown, ...args: unknown[]): void {
    this.log(LEVELS.CRITICAL, msg, ...args);
  }
  /** ERROR with the error attached: pass it as `logOpts({ excInfo: err })`. */
  exception(msg: unknown, ...args: unknown[]): void {
    this.log(LEVELS.ERROR, msg, ...args);
  }

  /** Runs the logger's filters, then every handler up the propagation chain. */
  handle(record: LogRecord): void {
    if (this.disabled || !this.filter(record)) return;
    let found = 0;
    for (let l: OrchestratorLogger | null = this; l; l = l.propagate ? l.parent : null) {
      for (const h of l.handlers) {
        found++;
        if (record.levelno >= h.level) h.handle(record);
      }
    }
    // Python's lastResort: with no handler anywhere, WARNING and above still reach stderr.
    if (found === 0 && record.levelno >= LEVELS.WARNING) lastResort.handle(record);
  }

  #logWithExtra(level: number, msg: unknown, args: unknown[]): void {
    const [rest, o] = ARGS_OPTS(args);
    const { extra, ...kw } = o; // the *_with_context `extra` is extra_data
    const opts: LogOptions =
      extra && Object.keys(extra).length > 0 ? { ...kw, extraData: extra } : kw;
    this.log(level, msg, ...rest, new LogOpts(opts));
  }

  /** Debug log with extra context: `logOpts({ extra })` becomes the line's extra_data. */
  debugWithContext(msg: unknown, ...args: unknown[]): void {
    this.#logWithExtra(LEVELS.DEBUG, msg, args);
  }
  /** Info log with extra context. */
  infoWithContext(msg: unknown, ...args: unknown[]): void {
    this.#logWithExtra(LEVELS.INFO, msg, args);
  }
  /** Warning log with extra context. */
  warningWithContext(msg: unknown, ...args: unknown[]): void {
    this.#logWithExtra(LEVELS.WARNING, msg, args);
  }
  /** Error log with extra context. */
  errorWithContext(msg: unknown, ...args: unknown[]): void {
    this.#logWithExtra(LEVELS.ERROR, msg, args);
  }
  /** Critical log with extra context. */
  criticalWithContext(msg: unknown, ...args: unknown[]): void {
    this.#logWithExtra(LEVELS.CRITICAL, msg, args);
  }
}

const root = new OrchestratorLogger("root", LEVELS.WARNING);
const lastResort = new (class extends Handler {
  emit(record: LogRecord): void {
    const err = (globalThis as ProcessLike).process?.stderr;
    if (err) err.write(`${record.getMessage()}\n`);
    else console.error(record.getMessage());
  }
})(LEVELS.WARNING);

/**
 * Python `logging.getLogger(name)`: the one logger with that name, created on first use, without
 * the continuum prefixing and auto-setup of `getLogger`.
 */
export function rawLogger(name: string): OrchestratorLogger {
  let logger = registry.get(name);
  if (!logger) {
    logger = new OrchestratorLogger(name);
    registry.set(name, logger);
  }
  return logger;
}
