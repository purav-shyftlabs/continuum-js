// Python str length and slicing count code points; JS strings count UTF-16 code units.

/** `len(s)`: the number of code points. */
export function pyLen(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** `s[start:stop]` by code points, with Python's negative-index and clamping rules. */
export function pySlice(s: string, start?: number | null, stop?: number | null): string {
  const cps = Array.from(s);
  const n = cps.length;
  const norm = (i: number | null | undefined, dflt: number): number =>
    i == null ? dflt : i < 0 ? Math.max(0, n + i) : Math.min(i, n);
  return cps.slice(norm(start, 0), norm(stop, n)).join("");
}
