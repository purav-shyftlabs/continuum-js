// Port of continuum/logging.py: structured logging with redaction (spec 03 section 2 row 4).
import { settings } from "../config/settings.js";
import { DevelopmentFormatter, JSONFormatter, PromptContentFilter } from "./formatters.js";
import { LangfuseHandler } from "./handlers.js";
import { ALIASES, LEVELS, type OrchestratorLogger, rawLogger, StreamHandler } from "./logger.js";

export { _Content, _Id, _pseudonym, logContent, logId } from "./content.js";
export {
  _contextForOutput,
  clearLogContext,
  getLogContext,
  LogContext,
  type LogContextOptions,
  type LogContextValues,
  setLogContext,
} from "./context.js";
export { DevelopmentFormatter, JSONFormatter, PromptContentFilter } from "./formatters.js";
export {
  LangfuseHandler,
  type LangfuseLogClient,
  type LangfuseProviderLike,
  setLangfuseProviderLookup,
} from "./handlers.js";
export {
  type FilterLike,
  Formatter,
  getLevelName,
  Handler,
  LEVELS,
  type Level,
  type LogOptions,
  LogOpts,
  LogRecord,
  type LogRecordInit,
  logOpts,
  OrchestratorLogger,
  StreamHandler,
  stdout,
  type TextStream,
} from "./logger.js";

/** Log levels supported by the SDK. */
export const LogLevel = {
  DEBUG: "DEBUG",
  INFO: "INFO",
  WARNING: "WARNING",
  ERROR: "ERROR",
  CRITICAL: "CRITICAL",
} as const;
export type LogLevel = (typeof LogLevel)[keyof typeof LogLevel];

/** Options for `setupLogging`. */
export interface SetupLoggingOptions {
  /** Log level name, any case (default: settings.logLevel); an unknown name means INFO. */
  level?: string | null;
  /** JSON lines (default: true in production and staging). */
  jsonFormat?: boolean | null;
  /** Send ERROR and above to Langfuse (default true). */
  enableLangfuseHandler?: boolean;
}

const loggers = new Map<string, OrchestratorLogger>();
let initialized = false;

/** Setup centralized logging: handlers with PromptContentFilter on the root `continuum` logger. */
export function setupLogging(options: SetupLoggingOptions = {}): void {
  const level = options.level ?? settings.logLevel;
  // getattr(logging, level.upper(), INFO): WARN, FATAL and NOTSET count too
  const upper = level.toUpperCase();
  const logLevel = Object.hasOwn(ALIASES, upper) ? (ALIASES[upper] as number) : LEVELS.INFO;
  const jsonFormat = options.jsonFormat ?? ["production", "staging"].includes(settings.environment);

  const root = rawLogger("continuum");
  root.setLevel(logLevel);
  root.handlers.length = 0;
  const formatter = jsonFormat ? new JSONFormatter() : new DevelopmentFormatter();

  const consoleHandler = new StreamHandler();
  consoleHandler.setFormatter(formatter);
  consoleHandler.setLevel(logLevel);
  // On the handler, not the logger: propagation runs ancestors' handlers but skips their filters.
  consoleHandler.addFilter(new PromptContentFilter());
  root.addHandler(consoleHandler);

  if (options.enableLangfuseHandler ?? true) {
    const langfuse = new LangfuseHandler(LEVELS.ERROR);
    langfuse.setFormatter(formatter);
    langfuse.addFilter(new PromptContentFilter());
    root.addHandler(langfuse);
  }

  root.propagate = false;
  initialized = true;
}

/**
 * Get a logger by Python module name (`getLogger("continuum.llm.client")`). Names outside the
 * `continuum` namespace are prefixed; no name means the root `continuum` logger. The first call
 * runs `setupLogging()`.
 */
export function getLogger(name?: string | null): OrchestratorLogger {
  if (!initialized) setupLogging();
  let full = name ?? "continuum";
  if (!full.startsWith("continuum")) full = `continuum.${full}`;
  let logger = loggers.get(full);
  if (!logger) {
    logger = rawLogger(full);
    loggers.set(full, logger);
  }
  return logger;
}

/** Get a child logger: `${parentName}.${childName}`. */
export function getChildLogger(parentName: string, childName: string): OrchestratorLogger {
  return getLogger(`${parentName}.${childName}`);
}

/** Get a properly namespaced logger for a module name. */
export function loggerForModule(moduleName: string): OrchestratorLogger {
  return getLogger(moduleName.startsWith("continuum.") ? moduleName : `continuum.${moduleName}`);
}

/** Clear the logger cache; returns the number of loggers cleared. */
export function clearLoggers(): number {
  const count = loggers.size;
  loggers.clear();
  return count;
}

/** Number of cached loggers. */
export function getLoggerCount(): number {
  return loggers.size;
}
