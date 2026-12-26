export interface ConcurrentOptions {
  signal?: AbortSignal;
}

function abortReasonError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  if (typeof signal.reason === 'string' && signal.reason.trim()) {
    return new Error(signal.reason);
  }
  return new Error('操作已中止。');
}

// Wait for in-flight work before rejecting, so callers can safely close shared clients.
export async function forEachConcurrent<T>(
  items: readonly T[],
  limit: number,
  action: (item: T, index: number) => Promise<void>,
  options?: ConcurrentOptions,
): Promise<void> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error('并发数必须是正整数');
  }
  if (options?.signal?.aborted) {
    throw abortReasonError(options.signal);
  }

  let next = 0;
  let stopped = false;
  let failure: unknown;

  async function worker(): Promise<void> {
    while (!stopped && next < items.length) {
      if (options?.signal?.aborted) {
        if (!stopped) {
          stopped = true;
          failure = abortReasonError(options.signal);
        }
        break;
      }
      const index = next++;
      try {
        await action(items[index], index);
      } catch (error) {
        if (!stopped) {
          stopped = true;
          failure = error;
        }
      }
    }
  }

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (stopped) {
    throw failure;
  }
}

const queues = new Map<string, Promise<void>>();

// Serialize only shared filesystem or state updates; network transfers remain concurrent.
export async function withSerial<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) || Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>(resolve => {
    release = resolve;
  });
  const tail = previous.then(() => turn);
  queues.set(key, tail);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (queues.get(key) === tail) {
      queues.delete(key);
    }
  }
}
