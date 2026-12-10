// Python fixed-point formatting and `round()`: correctly rounded, half-even on exact ties.
// JS `toFixed` is correctly rounded too but breaks exact ties away from zero.

/** `"%.{n}f" % x` (and `f"{x:.{n}f}"`) for 0 <= n <= 100. */
export function pyFixed(x: number, n: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  const sign = x < 0 || Object.is(x, -0) ? "-" : "";
  const a = Math.abs(x);
  if (a >= 1e21) return `${sign}${BigInt(a)}${n > 0 ? `.${"0".repeat(n)}` : ""}`;
  // An exact tie at digit n+1 means a has exactly n+1 fractional bits.
  const scaled = a * 2 ** (n + 1);
  if (Number.isInteger(scaled) && !Number.isInteger(a * 2 ** n)) {
    // a * 10**n = t / 2 with t odd; half-even picks the even neighbour.
    const t = BigInt(scaled) * 5n ** BigInt(n);
    const q = t / 2n + ((t / 2n) % 2n);
    const digits = q.toString().padStart(n + 1, "0");
    const int = digits.slice(0, digits.length - n);
    return `${sign}${int}${n > 0 ? `.${digits.slice(digits.length - n)}` : ""}`;
  }
  return `${sign}${a.toFixed(n)}`;
}

/** `round(x, ndigits)` for ndigits >= 0 (float result, half-even on exact binary ties). */
export function pyRound(x: number, ndigits = 0): number {
  if (!Number.isFinite(x)) return x;
  return Number(pyFixed(x, ndigits));
}
