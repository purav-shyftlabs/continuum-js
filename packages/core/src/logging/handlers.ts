// LangfuseHandler: ERROR and CRITICAL records become events on the current Langfuse trace.
import { pyStr } from "../compat/py-repr.js";
import { settings } from "../config/settings.js";
import { getLogContext } from "./context.js";
import { Handler, LEVELS, type Level, type LogRecord } from "./logger.js";

/** The Langfuse client wrapper the observability registry provides (`.isEnabled`, raw `.client`). */
export interface LangfuseLogClient {
  readonly isEnabled: boolean;
  readonly client: { event(body: Record<string, unknown>): unknown } | null;
}

/** What `getProvider("langfuse")` returns in the observability registry. */
export interface LangfuseProviderLike {
  readonly isEnabled: boolean;
  readonly client: LangfuseLogClient | null;
}

// Seam owned by 06 (observability providers registry, Python get_provider("langfuse")): the
// registry installs its lookup here when it lands. Until then no client is found and emit no-ops.
let langfuseProvider: (() => LangfuseProviderLike | null | undefined) | null = null;

/** Installs the observability registry's `getProvider("langfuse")` lookup. */
export function setLangfuseProviderLookup(
  lookup: (() => LangfuseProviderLike | null | undefined) | null,
): void {
  langfuseProvider = lookup;
}

/** Sends ERROR and CRITICAL records to Langfuse as events on the current trace. */
export class LangfuseHandler extends Handler {
  #client: LangfuseLogClient | null = null;

  constructor(minLevel: Level = LEVELS.ERROR) {
    super(minLevel);
  }

  /** Lazy lookup of the Langfuse client; failures leave it unset. */
  _getClient(): LangfuseLogClient | null {
    if (this.#client === null) {
      try {
        const provider = langfuseProvider?.();
        if (provider?.isEnabled) this.#client = provider.client;
      } catch {
        // observability not available
      }
    }
    return this.#client;
  }

  emit(record: LogRecord): void {
    const client = this._getClient();
    if (client === null || !client.isEnabled) return;
    try {
      const context = getLogContext();
      const traceId = context.trace_id;
      const metadata: Record<string, unknown> = {
        logger: record.name,
        module: record.module,
        function: record.funcName,
        line: record.lineno,
        level: record.levelname,
        environment: settings.environment,
      };
      const err = record.excInfo;
      if (err) {
        metadata.exception_type = err instanceof Error ? err.name : typeof err;
        metadata.exception_message = pyStr(err);
      }
      for (const [k, v] of Object.entries(context)) if (v) metadata[k] = v;
      if (traceId && client.client) {
        try {
          client.client.event({
            traceId,
            name: `log.${record.levelname.toLowerCase()}`,
            input: { message: record.getMessage() },
            metadata,
            level: record.levelno >= LEVELS.ERROR ? "ERROR" : "WARNING",
          });
        } catch {
          // don't fail on logging errors
        }
      }
    } catch {
      // never let logging handler errors propagate
    }
  }
}
