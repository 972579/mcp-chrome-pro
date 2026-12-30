import { describe, expect, it } from 'vitest';
import { isSameName } from '../packages/engine/src/names';

/** Compare two names that were read some seconds apart. */
const same = (before: string, now: string, seconds = 5) => isSameName(before, now, seconds * 1000);

describe('isSameName', () => {
  it.each([
    ['Delete (2)', 'Delete (13)'],
    ['重新发送 59s', '重新发送 41s'],
    ['购物车（3）', '购物车（4）'],
    ['Buy', 'Buy'],
    ['Book 10:30', 'Book 10:30'],
  ])('takes %s and %s for the same, because only a count differs', (before, now) =>
    expect(same(before, now)).toBe(true),
  );

  it.each([
    ['View', 'Remove'],
    ['Delete order 42', 'Delete order 43'],
    ['Book 10:30', 'Book 17:45'],
    ['Book 10:30', 'Book 10:45'],
    ['Book 10:30', 'Book 11:30'],
    ['Book 10:30', 'Book'],
    ['From 10:30 to 11:30', 'From 10:30 to 12:30'],
  ])('does not take %s and %s for the same', (before, now) =>
    expect(same(before, now)).toBe(false),
  );

  it('knows a countdown and a stopwatch by how far they have come', () => {
    expect(same('Resend 1:02', 'Resend 0:57', 5)).toBe(true);
    expect(same('Stop 0:58', 'Stop 1:28', 30)).toBe(true);
    expect(same('Resend 1:02', 'Resend 0:57', 60)).toBe(false);
  });

  it('knows a clock by the minutes that have passed', () => {
    expect(same('Clock in 09:59', 'Clock in 10:00', 40)).toBe(true);
    expect(same('Clock in 09:59', 'Clock in 10:04', 300)).toBe(true);
    expect(same('Clock in 10:00', 'Clock in 09:30', 40)).toBe(false);
  });
});
