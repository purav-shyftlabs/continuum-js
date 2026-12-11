// `datetime.isoformat()` for aware UTC datetimes, and `datetime.fromisoformat()`.
import { pyReprStr } from "./py-repr.js";

const p = (n: number, w = 2): string => String(n).padStart(w, "0");

/**
 * `datetime.fromtimestamp(us / 1e6, UTC).isoformat()` for an epoch time in microseconds:
 * `YYYY-MM-DDTHH:MM:SS[.ffffff]+00:00`, omitting the fraction when the microsecond is 0.
 */
export function pyIsoformat(epochMicros: number): string {
  const ms = Math.floor(epochMicros / 1000);
  const d = new Date(ms);
  const micro = d.getUTCMilliseconds() * 1000 + (epochMicros - ms * 1000);
  const base =
    `${p(d.getUTCFullYear(), 4)}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
  return `${base}${micro ? `.${p(micro, 6)}` : ""}+00:00`;
}

/** `datetime.now(UTC).isoformat()` (millisecond precision). */
export function pyIsoNow(): string {
  return pyIsoformat(Date.now() * 1000);
}

// Python `datetime.fromisoformat` forms: date, then optional [T ]HH[:MM[:SS[.f+]]] and offset.
// shortcut: no basic (20200101) or week dates, no other separators, no offset fractions; add when a
// shared value needs them (Python itself only writes the extended form).
const ISO =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?(?:(Z)|([+-])(\d{2})(?::?(\d{2})(?::?(\d{2}))?)?)?)?$/;

const valueError = (message: string): Error =>
  Object.assign(new Error(message), { name: "ValueError" });

/**
 * A Python `datetime` as `fromisoformat` reads it: wall-clock fields, microseconds and the UTC offset
 * (`null` for a naive datetime), so a Python-written timestamp re-emits byte for byte.
 */
export class PyDateTime {
  constructor(
    readonly year: number,
    readonly month: number,
    readonly day: number,
    readonly hour = 0,
    readonly minute = 0,
    readonly second = 0,
    readonly microsecond = 0,
    /** UTC offset in seconds; `null` for a naive datetime. */
    readonly utcOffset: number | null = 0,
  ) {}

  /** `datetime.now(UTC)` (millisecond precision). */
  static now(): PyDateTime {
    return PyDateTime.fromDate(new Date());
  }

  /** An aware UTC datetime at the instant of `date`. */
  static fromDate(date: Date): PyDateTime {
    return new PyDateTime(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds() * 1000,
      0,
    );
  }

  /** `datetime.fromisoformat(s)`; throws `ValueError` with Python's message. */
  static fromisoformat(s: string): PyDateTime {
    const m = ISO.exec(s);
    if (!m) throw valueError(`Invalid isoformat string: ${pyReprStr(s)}`);
    const n = (i: number): number => Number(m[i] ?? 0);
    const [year, month, day, hour, minute, second] = [n(1), n(2), n(3), n(4), n(5), n(6)];
    const micro = Number((m[7] ?? "").slice(0, 6).padEnd(6, "0"));
    if (year === 0) throw valueError("year 0 is out of range");
    if (month < 1 || month > 12) throw valueError("month must be in 1..12");
    if (day < 1 || day > daysInMonth(year, month)) {
      throw valueError("day is out of range for month");
    }
    if (hour > 23) throw valueError("hour must be in 0..23");
    if (minute > 59) throw valueError("minute must be in 0..59");
    if (second > 59) throw valueError("second must be in 0..59");
    let offset: number | null = null;
    if (m[8]) offset = 0;
    else if (m[9]) offset = (m[9] === "-" ? -1 : 1) * (n(10) * 3600 + n(11) * 60 + n(12));
    if (offset !== null && Math.abs(offset) >= 86_400) {
      // Python validates the summed offset (minutes above 59 are fine) and shows its timedelta repr.
      const days = Math.floor(offset / 86_400);
      const secs = offset - days * 86_400;
      const td = [`days=${days}`, ...(secs ? [`seconds=${secs}`] : [])].join(", ");
      throw valueError(
        "offset must be a timedelta strictly between -timedelta(hours=24) and " +
          `timedelta(hours=24), not datetime.timedelta(${td}).`,
      );
    }
    return new PyDateTime(year, month, day, hour, minute, second, micro, offset);
  }

  /** `datetime.isoformat()`: `YYYY-MM-DDTHH:MM:SS[.ffffff][+HH:MM[:SS]]`. */
  isoformat(): string {
    const base =
      `${p(this.year, 4)}-${p(this.month)}-${p(this.day)}` +
      `T${p(this.hour)}:${p(this.minute)}:${p(this.second)}`;
    const frac = this.microsecond ? `.${p(this.microsecond, 6)}` : "";
    if (this.utcOffset === null) return base + frac;
    const abs = Math.abs(this.utcOffset);
    const secs = abs % 60;
    const off =
      `${this.utcOffset < 0 ? "-" : "+"}${p(Math.floor(abs / 3600))}:${p(Math.floor(abs / 60) % 60)}` +
      (secs ? `:${p(secs)}` : "");
    return base + frac + off;
  }

  /** The instant as a `Date` (a naive datetime is read as UTC; sub-millisecond digits are dropped). */
  toDate(): Date {
    const d = new Date(0);
    d.setUTCFullYear(this.year, this.month - 1, this.day);
    d.setUTCHours(this.hour, this.minute, this.second, Math.floor(this.microsecond / 1000));
    return new Date(d.getTime() - (this.utcOffset ?? 0) * 1000);
  }
}

function daysInMonth(year: number, month: number): number {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] as number;
}
