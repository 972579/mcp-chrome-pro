/** Turns for things that only one script can use at a time: a tab, or the next download. */
import { RUN_LIMITS } from '@mcp-chrome-pro/protocol';
import { ToolError } from './errors';

/** The end of the line for each thing; resolves when everyone in the line is done. */
const lines = new Map<string, Promise<void>>();

export interface Turn {
  /** Whether someone else had to finish first. */
  waited: boolean;
  /** Lets the next one in. Calling it again does nothing. */
  end: () => void;
}

/**
 * Wait for a turn, in the order of asking. Nobody waits longer than the bridge allows for, so a
 * script never starts after its client was told that it failed.
 * @param key What is needed, for example `tab 12`.
 * @param busy Gives the error message when it does not become free in time.
 * @param signal Ends the waiting, for example because the client is gone. Nobody gets a turn after
 *   that, because the one who asked may not be there any more to end it.
 * @param patienceMs Longest time to wait.
 * @returns The turn, which the caller must end; rejects when it did not get one.
 */
export async function takeTurn(
  key: string,
  busy: () => string,
  signal?: AbortSignal,
  patienceMs: number = RUN_LIMITS.queueMs,
): Promise<Turn> {
  signal?.throwIfAborted();
  const before = lines.get(key);
  let end!: () => void;
  const mine = new Promise<void>((resolve) => (end = resolve));
  // Someone who gives up still has to be passed: the line goes on when those before are done, too.
  const line = before ? before.then(() => mine) : mine;
  lines.set(key, line);
  void line.then(() => {
    if (lines.get(key) === line) lines.delete(key);
  });
  if (!before) return { waited: false, end };
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ToolError(busy())), patienceMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal!.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      void before.then(() => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  } catch (error) {
    end();
    throw error;
  }
  return { waited: true, end };
}
