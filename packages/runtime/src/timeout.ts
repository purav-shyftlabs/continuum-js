// `asyncio.wait_for(p, timeout)` (spec 06 §4.5): rejects with TimeoutError after `ms`. Unlike Python,
// the underlying promise keeps running; callers that can stop it pass an AbortSignal themselves.

/** Python's `TimeoutError`, raised by `withTimeout`. */
export class TimeoutError extends Error {
  constructor(message = "") {
    super(message);
    this.name = "TimeoutError";
  }
}

/** Resolves like `promise`, or rejects with `TimeoutError` after `ms` milliseconds. */
export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
