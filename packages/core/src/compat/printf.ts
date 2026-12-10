// The subset of Python's `%` operator that logging uses: %s %r %d %i %f %.Nf %%.
import { pyRepr, pyStr } from "./py-repr.js";
import { pyFixed } from "./py-round.js";

const SPEC = /%(?:\.(\d+))?(.)/gs;

class FormatError extends Error {}

function toInt(v: unknown): string {
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number" && Number.isFinite(v)) return BigInt(Math.trunc(v)).toString();
  throw new FormatError();
}

function toFloat(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return Number(v);
  if (typeof v === "bigint") return Number(v);
  throw new FormatError();
}

/**
 * `fmt % tuple(args)`, except that empty `args` leaves `fmt` untouched (as logging does).
 * Where Python would raise, returns `fmt + " <format error>"` instead of throwing.
 */
export function printf(fmt: string, args: readonly unknown[]): string {
  if (args.length === 0) return fmt;
  let i = 0;
  const next = (): unknown => {
    if (i >= args.length) throw new FormatError();
    return args[i++];
  };
  try {
    const out = fmt.replace(SPEC, (_m, prec: string | undefined, conv: string) => {
      if (conv === "%" && prec === undefined) return "%";
      if (conv === "f") return pyFixed(toFloat(next()), prec === undefined ? 6 : Number(prec));
      if (prec !== undefined) throw new FormatError();
      if (conv === "s") return pyStr(next());
      if (conv === "r") return pyRepr(next());
      if (conv === "d" || conv === "i") return toInt(next());
      throw new FormatError();
    });
    if (i !== args.length || /%$/.test(fmt.replace(SPEC, ""))) throw new FormatError();
    return out;
  } catch (e) {
    if (e instanceof FormatError) return `${fmt} <format error>`;
    throw e;
  }
}
