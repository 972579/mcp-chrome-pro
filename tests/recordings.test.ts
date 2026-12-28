import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Recordings } from '../packages/extension/src/background/recordings';
import { endUses, IN_USE_MS, noteUse } from '../packages/extension/src/background/tab-use';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  Recordings.end();
  endUses('a');
  endUses('b');
  vi.useRealTimers();
});

describe('Recordings', () => {
  const discard = vi.fn();
  const recordings = new Recordings<string>(discard);
  const others = new Recordings<string>(discard);
  beforeEach(() => void discard.mockClear());

  it('gives a recording only to the session that started it', () => {
    recordings.set(1, 'a', 'mine');
    expect(recordings.get(1, 'a')).toBe('mine');
    expect(recordings.get(1, 'b')).toBeUndefined();
    expect(recordings.get(2, 'a')).toBeUndefined();
  });

  it('ends with its session, whatever its kind, and leaves those of others', () => {
    recordings.set(1, 'a', 'one');
    recordings.set(2, 'b', 'two');
    others.set(1, 'a', 'three');
    Recordings.end('a');
    expect(discard.mock.calls).toEqual([
      ['one', 1],
      ['three', 1],
    ]);
    expect(recordings.get(1, 'a')).toBeUndefined();
    expect(recordings.get(2, 'b')).toBe('two');
    Recordings.end();
    expect(recordings.get(2, 'b')).toBeUndefined();
  });

  it('is not stopped again when its owner has finished it', () => {
    recordings.set(1, 'a', 'one');
    recordings.delete(1);
    Recordings.end('a');
    expect(discard).not.toHaveBeenCalled();
  });

  it('is replaced by its owner, but not by another client that is at work', async () => {
    recordings.set(1, 'a', 'one');
    noteUse('a', 1);
    await expect(recordings.claim(1, 'b')).rejects.toThrow('Another client is recording tab 1');
    expect(recordings.get(1, 'a')).toBe('one');
    await recordings.claim(1, 'a');
    expect(discard).toHaveBeenCalledWith('one', 1);
  });

  it('does not block a tab that its owner has left', async () => {
    recordings.set(1, 'a', 'one');
    noteUse('a', 1);
    vi.advanceTimersByTime(IN_USE_MS);
    await recordings.claim(1, 'b');
    expect(discard).toHaveBeenCalledWith('one', 1);
  });
});
