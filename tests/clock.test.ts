import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { poll, type Attempt } from '../packages/extension/src/background/clock';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('poll', () => {
  /** Poll until `ready()`, and return the times of all attempts. */
  const times = async (
    ready: () => boolean,
    changed?: (ms: number) => Promise<unknown>,
    attemptMs = 0,
  ) => {
    const start = Date.now();
    const list: number[] = [];
    const attempt = async (): Promise<Attempt<null>> => {
      list.push(Date.now() - start);
      if (attemptMs) await new Promise((resolve) => setTimeout(resolve, attemptMs));
      return ready() ? { done: true, value: null } : { done: false, why: 'not yet', changed };
    };
    const done = poll(attempt, 1000, 'wait').catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(2000);
    return { list, result: await done };
  };
  const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('looks again at growing distances, and says why it gave up', async () => {
    const { list, result } = await times(() => false);
    expect(list.slice(0, 8)).toEqual([0, 5, 15, 35, 75, 135, 215, 315]);
    expect(result).toBe('wait: timed out after 1000ms, not yet');
  });

  it('looks again as soon as something has changed', async () => {
    const start = Date.now();
    const { list } = await times(
      () => Date.now() - start >= 330,
      (ms) => after(Math.min(ms, Math.max(330 - (Date.now() - start), 0))),
    );
    expect(list.at(-1)).toBe(330);
  });

  it('does not keep a page busy that changes all the time', async () => {
    const { list } = await times(
      () => false,
      () => Promise.resolve(),
    );
    expect(list.length).toBeLessThanOrEqual(252);
    const slow = await times(
      () => false,
      () => Promise.resolve(),
      50,
    );
    // Half of the time is left to the page.
    expect(slow.list.length).toBeLessThanOrEqual(13);
  });
});
