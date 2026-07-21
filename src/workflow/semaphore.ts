import { WorkflowCancelledError } from "./errors.js";

interface Waiter {
  resolve(release: () => void): void;
  reject(error: unknown): void;
  signal: AbortSignal;
  onAbort(): void;
}

export class Semaphore {
  readonly #capacity: number;
  #active = 0;
  readonly #waiters: Waiter[] = [];
  #drainScheduled = false;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError("Semaphore capacity must be a positive integer");
    }
    this.#capacity = capacity;
  }

  get active(): number {
    return this.#active;
  }

  async acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw abortReason(signal);

    if (
      this.#active < this.#capacity &&
      this.#waiters.length === 0 &&
      !this.#drainScheduled
    ) {
      this.#active += 1;
      return this.#createRelease();
    }

    return await new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        signal,
        onAbort: () => {
          const index = this.#waiters.indexOf(waiter);
          if (index >= 0) this.#waiters.splice(index, 1);
          reject(abortReason(signal));
        },
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  #createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active -= 1;
      this.#scheduleDrain();
    };
  }

  #scheduleDrain(): void {
    if (this.#drainScheduled) return;
    this.#drainScheduled = true;
    setImmediate(() => {
      this.#drainScheduled = false;
      this.#drain();
    });
  }

  #drain(): void {
    while (this.#active < this.#capacity && this.#waiters.length > 0) {
      const waiter = this.#waiters.shift();
      if (waiter === undefined) return;
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      if (waiter.signal.aborted) {
        waiter.reject(abortReason(waiter.signal));
        continue;
      }
      this.#active += 1;
      waiter.resolve(this.#createRelease());
    }
  }
}

export async function acquireSemaphores(
  semaphores: readonly Semaphore[],
  signal: AbortSignal,
): Promise<() => void> {
  const releases: Array<() => void> = [];
  try {
    for (const semaphore of semaphores) {
      releases.push(await semaphore.acquire(signal));
    }
  } catch (error) {
    for (const release of releases.reverse()) release();
    throw error;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const release of releases.reverse()) release();
  };
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new WorkflowCancelledError();
}

