// pycompat conformance: the cases in fixtures/pycompat against @shyftlabs/continuum-core's compat helpers.
import {
  fnmatch,
  fnmatchTranslate,
  PyDateTime,
  printf,
  pyCasefold,
  pyFloatRepr,
  pyIsoformat,
  pyJsonDumps,
  pyJsonLoads,
  pyLen,
  pyRepr,
  pyRound,
  pySlice,
  pyStrip,
} from "@shyftlabs/continuum-core";
import { defineArea } from "./cases.js";

/** Float inputs JSON cannot carry are written as Python's repr. */
const toFloat = (v: number | string): number =>
  typeof v === "number" ? v : v === "nan" ? Number.NaN : v === "inf" ? Infinity : -Infinity;

/** `{"$datetime_ms": n}` leaves stand for datetimes; str(datetime) uses a space separator. */
const pyStrLeaves = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(pyStrLeaves);
  if (v !== null && typeof v === "object") {
    const ms = (v as { $datetime_ms?: number }).$datetime_ms;
    if (ms !== undefined) return `${pyIsoformat(ms * 1000).replace("T", " ")}`;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pyStrLeaves(x)]));
  }
  return v;
};

defineArea("pycompat", {
  repr: (i) => pyRepr(i.value),
  "json-dumps": (i) => pyJsonDumps(i.value, { sortKeys: i.sort_keys, ensureAscii: i.ensure_ascii }),
  "json-dumps-default": (i) => {
    const json = pyJsonDumps(pyStrLeaves(i.value));
    return { json, len: pyLen(json) };
  },
  isoformat: (i) => pyIsoformat(i.epoch_us),
  "float-str": (i) => pyFloatRepr(toFloat(i.value)),
  fnmatch: (i) => ({ match: fnmatch(i.name, i.pattern), translate: fnmatchTranslate(i.pattern) }),
  casefold: (i) => pyCasefold(i.value),
  strip: (i) => pyStrip(i.value),
  len: (i) => ({ len: pyLen(i.value), slice: pySlice(i.value, i.start, i.stop) }),
  printf: (i) => {
    const out = printf(i.format, i.args);
    // Logging renders a bad format instead of raising; the case records Python's `%` raising.
    if (out === `${i.format} <format error>`) throw new Error("format error");
    return out;
  },
  round: (i) => pyRound(i.value, i.ndigits),
  "repr-codepoints": (i) => pyRepr(i.value),
  fromisoformat: (i) => {
    try {
      return PyDateTime.fromisoformat(i.value).isoformat();
    } catch (e) {
      throw Object.assign(e as Error, { pyName: (e as Error).name });
    }
  },
  "json-loads": (i) => pyJsonDumps(pyJsonLoads(i.text)),
});
