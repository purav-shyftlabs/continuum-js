// Seeded sampling for the dataset scripts. Python's random.Random(42) (Mersenne Twister) is not
// reproduced: a seeded mulberry32 gives a stable but different selection (spec 07 §4).

/** A seeded PRNG returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `rng.sample(population, k)`: k distinct items in selection order (partial Fisher-Yates). */
export function sample<T>(rng: () => number, population: readonly T[], k: number): T[] {
  const pool = [...population];
  if (k < 0 || k > pool.length)
    throw new RangeError("Sample larger than population or is negative");
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rng() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j] as T, pool[i] as T];
  }
  return pool.slice(0, k);
}

/** `rng.choice(seq)`. */
export function choice<T>(rng: () => number, seq: readonly T[]): T {
  if (seq.length === 0) throw new RangeError("Cannot choose from an empty sequence");
  return seq[Math.floor(rng() * seq.length)] as T;
}
