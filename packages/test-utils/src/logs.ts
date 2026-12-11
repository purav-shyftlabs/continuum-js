import { Handler, type Level, type LogRecord, pyRepr } from "@shyftlabs/continuum-core";
import { onTestFinished, vi } from "vitest";
import { getLogger, LEVELS } from "./pending.js";

/** Distinctive sentinel for the log-canary suite (tests/unit/test_log_canary.py). */
export const CANARY = "ZZQX-CANARY-NEVER-LOG-ME-7f3a";

export interface CapturedLogs {
  records: LogRecord[];
  /** Each record's message, then one `extra[key]=repr(value)` line per extra attribute (the canary Collector). */
  text(): string[];
}

class Collector extends Handler {
  readonly records: LogRecord[] = [];
  emit(record: LogRecord): void {
    this.records.push(record);
  }
}

/** Capture every record reaching `logger` (and its children), before any filter, for the current test (`caplog`). */
export function captureLogs({
  level = LEVELS.DEBUG,
  logger = "continuum",
}: {
  level?: Level;
  logger?: string;
} = {}): CapturedLogs {
  const target = getLogger(logger);
  const handler = new Collector();
  const savedLevel = target.level;
  target.addHandler(handler);
  target.setLevel(level);
  onTestFinished(() => {
    target.removeHandler(handler);
    target.level = savedLevel;
  });
  return {
    records: handler.records,
    text: () =>
      handler.records.flatMap((r) => {
        let message: string;
        try {
          message = r.getMessage();
        } catch (e) {
          message = `<unrenderable record: ${String(e)}>`;
        }
        return [message, ...Object.entries(r.extra).map(([k, v]) => `extra[${k}]=${pyRepr(v)}`)];
      }),
  };
}

/** Fail when nothing was logged, or when any line contains the canary. */
export function assertClean(rendered: string[], path: string): void {
  if (rendered.length === 0) {
    throw new Error(`${path}: nothing was logged -- this test is not exercising the path`);
  }
  const offenders = rendered.filter((line) => line.includes(CANARY));
  if (offenders.length > 0) {
    throw new Error(
      `${path} logged the user's input.\nWrap the value in log_content() at the site that produced:\n  ${offenders.map((l) => l.slice(0, 200)).join("\n  ")}`,
    );
  }
}

/** Capture (and silence) process stdout/stderr writes for the current test (`capsys`). */
export function captureStdio(): { out: () => string; err: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  const text = (c: string | Uint8Array) =>
    typeof c === "string" ? c : new TextDecoder().decode(c);
  const sink = (buf: string[]) => (c: string | Uint8Array) => {
    buf.push(text(c));
    return true;
  };
  const spies = [
    vi.spyOn(process.stdout, "write").mockImplementation(sink(out)),
    vi.spyOn(process.stderr, "write").mockImplementation(sink(err)),
  ];
  onTestFinished(() => {
    for (const s of spies) s.mockRestore();
  });
  return { out: () => out.join(""), err: () => err.join("") };
}
