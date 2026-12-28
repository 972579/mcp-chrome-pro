import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  endUses,
  IN_USE_MS,
  noteUse,
  startUse,
  whoUses,
} from '../packages/extension/src/background/tab-use';
import { takeTurn } from '../packages/extension/src/background/turns';
import { RUN_LIMITS } from '../packages/protocol/src/index';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  endUses('a');
  endUses('b');
  vi.useRealTimers();
});

describe('whoUses', () => {
  it('tells the own use from that of others, for two minutes', () => {
    noteUse('a', 1);
    expect(whoUses('a', 1)).toEqual({ own: true, others: false });
    expect(whoUses('b', 1)).toEqual({ own: false, others: true });
    vi.advanceTimersByTime(IN_USE_MS - 1);
    expect(whoUses('b', 1).others).toBe(true);
    vi.advanceTimersByTime(1);
    expect(whoUses('b', 1).others).toBe(false);
  });

  it('counts a running script however long it takes, and two minutes after it', () => {
    const end = startUse('a', 1);
    vi.advanceTimersByTime(IN_USE_MS * 2);
    expect(whoUses('b', 1).others).toBe(true);
    end();
    vi.advanceTimersByTime(IN_USE_MS - 1);
    expect(whoUses('b', 1).others).toBe(true);
    vi.advanceTimersByTime(1);
    expect(whoUses('b', 1).others).toBe(false);
  });

  it('forgets a session that ended', () => {
    noteUse('a', 1);
    endUses('a');
    expect(whoUses('b', 1).others).toBe(false);
  });
});

describe('takeTurn', () => {
  /** Whether a promise is settled by now. */
  const isDone = async (promise: Promise<unknown>) => {
    let done = false;
    promise.then(
      () => (done = true),
      () => (done = true),
    );
    await vi.advanceTimersByTimeAsync(0);
    return done;
  };

  it('gives turns in order, and at once when nobody is there', async () => {
    const first = await takeTurn('x', 'busy');
    expect(first.waited).toBe(false);
    const second = takeTurn('x', 'busy');
    const third = takeTurn('x', 'busy');
    expect((await takeTurn('other', 'busy')).waited).toBe(false);
    expect(await isDone(second)).toBe(false);
    first.end();
    expect((await second).waited).toBe(true);
    expect(await isDone(third)).toBe(false);
    (await second).end();
    (await third).end();
    await vi.advanceTimersByTimeAsync(0);
    expect((await takeTurn('x', 'busy')).waited).toBe(false);
  });

  it('gives up after the time the bridge allows for, without letting others pass', async () => {
    const first = await takeTurn('y', 'busy');
    const second = takeTurn('y', 'it is busy');
    const failed = expect(second).rejects.toThrow('it is busy');
    await vi.advanceTimersByTimeAsync(RUN_LIMITS.queueMs);
    await failed;
    const third = takeTurn('y', 'busy');
    expect(await isDone(third)).toBe(false);
    first.end();
    (await third).end();
  });

  it('stops waiting when the run is aborted', async () => {
    const first = await takeTurn('z', 'busy');
    const abort = new AbortController();
    const second = takeTurn('z', 'busy', abort.signal);
    const failed = expect(second).rejects.toThrow('gone');
    abort.abort(new Error('gone'));
    await failed;
    first.end();
  });
});
