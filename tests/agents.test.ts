import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  busyMessage,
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
    const end = startUse('a', 1, Date.now());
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

describe('busyMessage', () => {
  it('names another client and when its script ends at the latest', () => {
    const end = startUse('b', 1, Date.now() + 45_000);
    const text = busyMessage('a', 1, 20_000);
    expect(text).toContain('Tab 1 did not become free within 20s, so nothing was done there.');
    expect(text).toContain(
      "Another client's script is using it. It ends within 45s at the latest.",
    );
    expect(text).toContain('newTab: true');
    end();
  });

  it('does not blame another client for an earlier script of the same one', () => {
    noteUse('b', 1);
    const end = startUse('a', 1, Date.now() - 1);
    const text = busyMessage('a', 1, 20_000);
    expect(text).toContain('an earlier one of yours that has not stopped yet');
    expect(text).not.toContain("Another client's");
    end();
  });

  it('makes no promise when the script is past its limit, or others only waited, too', () => {
    const end = startUse('b', 1, Date.now() - 1);
    expect(busyMessage('a', 1, 20_000)).not.toContain('at the latest');
    end();
    expect(busyMessage('a', 1, 20_000)).toContain('Other scripts were waiting for it, too.');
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
    const first = await takeTurn('x', () => 'busy');
    expect(first.waited).toBe(false);
    const second = takeTurn('x', () => 'busy');
    const third = takeTurn('x', () => 'busy');
    expect((await takeTurn('other', () => 'busy')).waited).toBe(false);
    expect(await isDone(second)).toBe(false);
    first.end();
    expect((await second).waited).toBe(true);
    expect(await isDone(third)).toBe(false);
    (await second).end();
    (await third).end();
    await vi.advanceTimersByTimeAsync(0);
    expect((await takeTurn('x', () => 'busy')).waited).toBe(false);
  });

  it('gives up after the time the bridge allows for, without letting others pass', async () => {
    const first = await takeTurn('y', () => 'busy');
    const second = takeTurn('y', () => 'it is busy');
    const failed = expect(second).rejects.toThrow('it is busy');
    await vi.advanceTimersByTimeAsync(RUN_LIMITS.queueMs);
    await failed;
    const third = takeTurn('y', () => 'busy');
    expect(await isDone(third)).toBe(false);
    first.end();
    (await third).end();
  });

  it('waits for a shorter time when the script has waited for something else before', async () => {
    const first = await takeTurn('w', () => 'busy');
    const second = takeTurn('w', () => 'busy', undefined, 500);
    const failed = expect(second).rejects.toThrow('busy');
    await vi.advanceTimersByTimeAsync(500);
    await failed;
    first.end();
  });

  it('stops waiting when the run is aborted', async () => {
    const first = await takeTurn('z', () => 'busy');
    const abort = new AbortController();
    const second = takeTurn('z', () => 'busy', abort.signal);
    const failed = expect(second).rejects.toThrow('gone');
    abort.abort(new Error('gone'));
    await failed;
    first.end();
  });

  it('gives nothing to a run that is over, not even what is free', async () => {
    await expect(takeTurn('v', () => 'busy', AbortSignal.abort(new Error('over')))).rejects.toThrow(
      'over',
    );
    expect((await takeTurn('v', () => 'busy')).waited).toBe(false);
  });
});
