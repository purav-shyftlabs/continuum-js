// Port of continuum/llm/dispatcher.py: priority dispatchers for LLM call scheduling.
//
// PriorityDispatcher is for external LLM APIs (Anthropic, OpenAI, Bedrock): N concurrent workers;
// when all are busy, calls queue up ordered by RunContext.priority (highest first, FIFO within a
// priority). TwoLevelDispatcher is for internal/self-hosted models (vLLM, SGLang): the same
// mechanism with the key (stage_priority, request_priority), matching Orla's two-level scheduler.
//
//   const dispatcher = new PriorityDispatcher(10);
//   await dispatcher.start();
//   const response = await dispatcher.dispatch(() => provider.acomplete(...), context.priority);
//
// asyncio.PriorityQueue becomes a binary min-heap with an awaitable get(); worker tasks become async
// loops started by start(). Differences from Python: stop() cannot cancel a call already running,
// so that call still settles its caller's promise; items still queued at stop() stay pending (as in
// Python) until the dispatcher is started again.
import { getLogger, pyFixed } from "@shyftlabs/continuum-core";

const logger = getLogger("continuum.llm.dispatcher");

// FIFO tiebreak within the same priority; one counter shared by both dispatchers (Python module global).
let seqCounter = 0;

type Key = readonly number[];

interface Item {
  key: Key;
  callFn: () => unknown;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

function less(a: Key, b: Key): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return (a[i] as number) < (b[i] as number);
  }
  return false;
}

/** asyncio.PriorityQueue: a min-heap whose get() waits for an item. */
class PriorityQueue {
  private readonly heap: Item[] = [];
  private waiters: (() => void)[] = [];

  qsize(): number {
    return this.heap.length;
  }

  put(item: Item): void {
    const h = this.heap;
    h.push(item);
    for (let i = h.length - 1; i > 0; ) {
      const p = (i - 1) >> 1;
      if (!less((h[i] as Item).key, (h[p] as Item).key)) break;
      [h[i], h[p]] = [h[p] as Item, h[i] as Item];
      i = p;
    }
    this.waiters.shift()?.();
  }

  /** Pop the smallest item, or null when empty. */
  pop(): Item | null {
    const h = this.heap;
    const top = h[0];
    if (top === undefined) return null;
    const last = h.pop() as Item;
    if (h.length > 0) {
      h[0] = last;
      for (let i = 0; ; ) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < h.length && less((h[l] as Item).key, (h[m] as Item).key)) m = l;
        if (r < h.length && less((h[r] as Item).key, (h[m] as Item).key)) m = r;
        if (m === i) break;
        [h[i], h[m]] = [h[m] as Item, h[i] as Item];
        i = m;
      }
    }
    return top;
  }

  /** Resolves when an item may be available (or when `wakeAll` runs). */
  wait(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  wakeAll(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }
}

/** The worker pool both dispatchers share; `label` names the class in logs. */
class Pool {
  readonly queue: PriorityQueue = new PriorityQueue();
  // One stop flag per started worker (Python's task list).
  workers: { stopped: boolean }[] = [];

  constructor(private readonly label: string) {}

  start(n: number): void {
    for (let i = 0; i < n; i++) {
      const worker = { stopped: false };
      this.workers.push(worker);
      void this.workerLoop(worker);
    }
    logger.debug("%s started with %s workers", this.label, n);
  }

  stop(): void {
    for (const w of this.workers) w.stopped = true;
    this.workers = [];
    this.queue.wakeAll();
  }

  enqueue<T>(key: Key, callFn: () => Promise<T> | T): { promise: Promise<T>; depth: number } {
    let resolve!: (value: unknown) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res as (value: unknown) => void;
      reject = rej;
    });
    this.queue.put({ key, callFn, resolve, reject });
    return { promise, depth: this.queue.qsize() };
  }

  private async workerLoop(worker: { stopped: boolean }): Promise<void> {
    while (!worker.stopped) {
      try {
        const item = this.queue.pop();
        if (item === null) {
          await this.queue.wait();
          continue;
        }
        const start = performance.now();
        try {
          item.resolve(await item.callFn());
        } catch (exc) {
          item.reject(exc);
        } finally {
          const elapsedMs = performance.now() - start;
          logger.debug("%s: call completed in %sms", this.label, pyFixed(elapsedMs, 0));
        }
      } catch (exc) {
        logger.error("%s worker error: %s", this.label, exc);
      }
    }
  }
}

/**
 * Priority-ordered dispatcher for external LLM APIs.
 *
 * Runs `maxConcurrent` workers. When all workers are busy, queued calls are served
 * highest-priority-first. Equal priorities are served FIFO.
 *
 * Priority scale: 1 (lowest / batch) … 5 (normal) … 10 (highest / urgent).
 */
export class PriorityDispatcher {
  readonly maxConcurrent: number;
  private readonly pool = new Pool("PriorityDispatcher");

  constructor(maxConcurrent = 10) {
    this.maxConcurrent = maxConcurrent;
  }

  /** Start the background workers. */
  async start(): Promise<void> {
    this.pool.start(this.maxConcurrent);
  }

  /** Stop all workers. Call on shutdown. */
  async stop(): Promise<void> {
    this.pool.stop();
  }

  /**
   * Enqueue `callFn` and await its result.
   *
   * @param callFn Zero-argument async callable that returns the LLM response.
   * @param priority Request priority (1-10). Higher values are served first.
   */
  async dispatch<T>(callFn: () => Promise<T> | T, priority = 5): Promise<T> {
    // Not awaited: Python's start() never suspends, so the put below happens in the same tick.
    if (this.pool.workers.length === 0) void this.start();
    const { promise, depth } = this.pool.enqueue([-priority, seqCounter++], callFn);
    if (depth > 5) {
      logger.warning("PriorityDispatcher queue depth=%s (priority=%s)", depth, priority);
    }
    return promise;
  }
}

/**
 * Two-level priority dispatcher for internal/self-hosted LLM models.
 *
 * Encodes Orla's two-level scheduler as one priority queue with the composite key
 * `(-stage_priority, -request_priority, seq)`: the stage level (AgentConfig.stage_priority, the
 * static weight of the agent type) always wins; within a stage, the request level
 * (RunContext.priority) decides.
 */
export class TwoLevelDispatcher {
  /** Number of parallel GPU/inference workers; match the model's actual concurrency. */
  readonly maxWorkers: number;
  private readonly pool = new Pool("TwoLevelDispatcher");

  constructor(maxWorkers = 4) {
    this.maxWorkers = maxWorkers;
  }

  /** Start the background workers. */
  async start(): Promise<void> {
    this.pool.start(this.maxWorkers);
  }

  /** Stop all workers. */
  async stop(): Promise<void> {
    this.pool.stop();
  }

  /**
   * Enqueue `callFn` and await its result.
   *
   * @param stagePriority Static priority of the agent type (AgentConfig.stage_priority).
   * @param requestPriority Runtime priority of this request (RunContext.priority).
   */
  async dispatch<T>(
    callFn: () => Promise<T> | T,
    stagePriority = 5,
    requestPriority = 5,
  ): Promise<T> {
    // Not awaited: Python's start() never suspends, so the put below happens in the same tick.
    if (this.pool.workers.length === 0) void this.start();
    const { promise, depth } = this.pool.enqueue(
      [-stagePriority, -requestPriority, seqCounter++],
      callFn,
    );
    if (depth > 5) {
      logger.warning(
        "TwoLevelDispatcher queue depth=%s (stage=%s, request=%s)",
        depth,
        stagePriority,
        requestPriority,
      );
    }
    return promise;
  }
}
