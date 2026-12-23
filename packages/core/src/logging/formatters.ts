// PromptContentFilter, JSONFormatter and DevelopmentFormatter (continuum/logging.py).
import { pyIsoNow } from "../compat/py-iso.js";
import { pyJsonDumps } from "../compat/py-json.js";
import { pySlice } from "../compat/py-len.js";
import { pyStr } from "../compat/py-repr.js";
import { settings } from "../config/settings.js";
import { redactMedia } from "../utils/media-redaction.js";
import { _Content, _Id } from "./content.js";
import { _contextForOutput } from "./context.js";
import { Formatter, type LogRecord } from "./logger.js";

/**
 * Keeps prompt and tool content out of the log unless asked for. One rule: an argument wrapped in
 * logContent()/logId() is withheld; nothing else is. Withholding needs no work (the wrappers render
 * redacted); this only unwraps them when LOG_PROMPT_CONTENT is on. Installed on handlers.
 */
export class PromptContentFilter {
  filter(record: LogRecord): boolean {
    if (!settings.logPromptContent) return true;
    // A mapping (for %(name)s interpolation) is left alone.
    if (Array.isArray(record.args) && record.args.length > 0) {
      record.args = record.args.map((a) =>
        // Revealed content still never carries base64 media (TS-only multimodal parts).
        a instanceof _Content ? redactMedia(a.value) : a instanceof _Id ? a.value : a,
      );
    }
    return true;
  }
}

/** Structured JSON lines for production (Python `json.dumps(log_data, default=str)`). */
export class JSONFormatter extends Formatter {
  override format(record: LogRecord): string {
    const data: Record<string, unknown> = {
      timestamp: pyIsoNow(),
      level: record.levelname,
      logger: record.name,
      message: record.getMessage(),
      module: record.module,
      function: record.funcName,
      line: record.lineno,
    };
    for (const [k, v] of Object.entries(_contextForOutput())) if (v) data[k] = v;
    if ("extra_data" in record.extra) Object.assign(data, record.extra.extra_data);
    if (record.excInfo) {
      const e = record.excInfo;
      data.exception = {
        type: e instanceof Error ? e.name : null,
        message: pyStr(e),
        traceback: this.formatException(e),
      };
    }
    data.environment = settings.environment;
    return pyJsonDumps(data, { default: pyStr });
  }
}

const COLORS: Record<string, string> = {
  DEBUG: "\x1b[36m", // Cyan
  INFO: "\x1b[32m", // Green
  WARNING: "\x1b[33m", // Yellow
  ERROR: "\x1b[31m", // Red
  CRITICAL: "\x1b[35m", // Magenta
  RESET: "\x1b[0m",
};

const p2 = (n: number): string => String(n).padStart(2, "0");

/** Human-readable, coloured lines for development. */
export class DevelopmentFormatter extends Formatter {
  static readonly COLORS: Readonly<Record<string, string>> = COLORS;

  override format(record: LogRecord): string {
    const color = COLORS[record.levelname] ?? COLORS.RESET;
    const reset = COLORS.RESET;
    const d = new Date();
    const timestamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    const context = _contextForOutput();
    const parts: string[] = [];
    if (context.trace_id) parts.push(`trace=${pySlice(context.trace_id, 0, 8)}`);
    if (context.user_id) parts.push(`user=${context.user_id}`);
    const contextStr = parts.length > 0 ? ` [${parts.join(", ")}]` : "";
    let message = `${timestamp} ${color}${record.levelname.padEnd(8)}${reset} ${record.name}${contextStr} - ${record.getMessage()}`;
    if (record.excInfo) message += `\n${this.formatException(record.excInfo)}`;
    return message;
  }
}
