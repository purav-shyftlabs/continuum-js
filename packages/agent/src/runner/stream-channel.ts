// The producer/consumer bridge behind AgentRunner.runStream (spec 01 §4.1). Python's run_stream is
// an async generator that publishes contextvars for its lifetime; a JS async generator body resumes
// in the async context of whoever calls next(), so the body runs as a producer task inside its own
// AsyncLocalStorage scopes and hands each event over a 1-slot channel.

/**
 * Thrown into the producer at its pending `emit()` when the consumer closes the stream early
 * (Python's GeneratorExit). Not an Error: stream code rethrows it untouched, so no error handling
 * or finalization runs for an abandoned stream.
 */
export class StreamClosed {}

/** Hand one value to the consumer; resolves when the consumer asks for the next one. */
export type Emit<T> = (value: T) => Promise<void>;

interface Pending<T> {
  value: T;
  resume(closed: boolean): void;
}

/**
 * Run `produce` lazily (on the first pull) and yield what it emits, one at a time: the producer is
 * parked at each `emit()` until the consumer pulls again, as an async generator parks at `yield`.
 * A producer error rejects the pull after its last emitted value. `return()` on the generator
 * rejects the parked `emit()` with {@link StreamClosed} and waits for the producer to unwind.
 */
export async function* channel<T>(
  produce: (emit: Emit<T>) => Promise<void>,
): AsyncGenerator<T, void, undefined> {
  const st: { pending: Pending<T> | null; settled: boolean; failure: { error: unknown } | null } = {
    pending: null,
    settled: false,
    failure: null,
  };
  let wake: (() => void) | null = null;
  const notify = (): void => {
    const w = wake;
    wake = null;
    w?.();
  };
  const emit: Emit<T> = (value) =>
    new Promise<void>((resolve, reject) => {
      st.pending = { value, resume: (closed) => (closed ? reject(new StreamClosed()) : resolve()) };
      notify();
    });
  const done = produce(emit).then(
    () => {
      st.settled = true;
      notify();
    },
    (error: unknown) => {
      st.settled = true;
      if (!(error instanceof StreamClosed)) st.failure = { error };
      notify();
    },
  );

  let parked: Pending<T> | null = null;
  try {
    for (;;) {
      if (st.pending === null && !st.settled) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      const p = st.pending as Pending<T> | null;
      if (p !== null) {
        st.pending = null;
        parked = p;
        yield p.value;
        parked = null;
        p.resume(false);
        continue;
      }
      if (st.failure) throw st.failure.error;
      return;
    }
  } finally {
    if (parked !== null) {
      parked.resume(true);
      await done;
    }
  }
}
