/** Waiting helpers. They run in the service worker, whose timers Chrome does not throttle. */
import { ToolError } from './errors';

/**
 * Sleep, ending early when the run is aborted.
 * @param ms Milliseconds to wait.
 * @param signal Abort signal of the current run.
 * @returns Resolves after the delay; rejects with the abort reason.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Wait for something that cannot be stopped, but no longer than the run goes on.
 * @param work What to wait for. It goes on by itself after an abort.
 * @param signal Abort signal of the current run.
 * @returns The result of `work`; rejects with the abort reason when that comes first.
 */
export async function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Wait for something that may never end, for example a call into a document that does not answer.
 * @param work What to wait for. It goes on by itself when the time is up.
 * @param ms Longest time to wait.
 * @param late Result when `work` has not ended by then.
 * @returns The result of `work`, or `late`; rejects when `work` does so in time.
 */
export async function within<T>(work: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeUp = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(late), ms);
  });
  try {
    return await Promise.race([work, timeUp]);
  } finally {
    clearTimeout(timer);
  }
}

/** Delays between attempts: quick at first, then steady. */
const BACKOFF_MS = [0, 5, 10, 20, 40, 60, 80];

/** Result of one try. `giveUp` ends the polling at once with `why` as the reason. */
export type Attempt<T> = { done: true; value: T } | { done: false; why: string; giveUp?: boolean };

/**
 * Repeat an attempt until it succeeds or time runs out.
 * @param attempt One try; returns why it is not done yet, or throws to stop at once.
 * @param timeoutMs Total time allowed.
 * @param what Text for the timeout error, e.g. `click "#save"`.
 * @param signal Abort signal of the current run.
 * @returns The value of the first successful attempt.
 */
export async function poll<T>(
  attempt: () => Promise<Attempt<T>>,
  timeoutMs: number,
  what: string,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (let i = 0; ; i += 1) {
    signal?.throwIfAborted();
    const result = await attempt();
    if (result.done) return result.value;
    if (result.giveUp) throw new ToolError(`${what}: ${result.why}`);
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      throw new ToolError(`${what}: timed out after ${timeoutMs}ms, ${result.why}`);
    await sleep(Math.min(BACKOFF_MS[i + 1] ?? 100, remaining), signal);
  }
}
