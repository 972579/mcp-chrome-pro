import { describe, expect, it } from 'vitest';
import { compareNames, haveRun, watchTimes, type WatchedTime } from '../packages/engine/src/names';

/** Compare two names that were read some seconds apart. */
const compare = (before: string, now: string, seconds = 5) =>
  compareNames(before, now, seconds * 1000);

describe('compareNames', () => {
  it.each([
    ['Delete (2)', 'Delete (13)'],
    ['重新发送 59s', '重新发送 41s'],
    ['购物车（3）', '购物车（4）'],
    ['Items (1,234)', 'Items (1,235)'],
    ['Items (1.234)', 'Items (1.235)'],
    ['Likes (1.2k)', 'Likes (1.3 k)'],
    ['Done (99.5%)', 'Done (100%)'],
    ['Buy', 'Buy'],
    ['Book 10:30', 'Book 10:30'],
  ])('takes %s and %s for the same, because only a count differs', (before, now) =>
    expect(compare(before, now)).toBe('same'),
  );

  it.each([
    ['View', 'Remove'],
    ['Delete order 42', 'Delete order 43'],
    ['Book 10:30', 'Book 17:45'],
    ['Book 10:30', 'Book 10:45'],
    ['Book 10:30', 'Book 11:30'],
    ['Book 10:30', 'Book'],
    ['From 10:30 to 11:30', 'From 10:30 to 12:30'],
    ['Book (10:30)', 'Book (14:45)'],
    ['支付（99.00）', '支付（129.00）'],
    ['Pay (1,299.00)', 'Pay (999.00)'],
    ['Pay (9.9)', 'Pay (19.9)'],
    ['上午场（10:30）', '上午场（10:45）'],
    ['Live [01:23:45]', 'Live [04:23:45]'],
    ['Delete order [42]', 'Delete order [43]'],
    ['[1]', '[2]'],
  ])('does not take %s and %s for the same', (before, now) =>
    expect(compare(before, now)).toBe('other'),
  );

  it('knows what may be a countdown or a stopwatch by how far it has come', () => {
    expect(compare('Resend 1:02', 'Resend 0:57', 5)).toBe('clock');
    expect(compare('Stop 0:58', 'Stop 1:28', 30)).toBe('clock');
    expect(compare('Resend 1:02', 'Resend 0:57', 60)).toBe('other');
    expect(compare('重新发送（0:59）', '重新发送（0:54）', 5)).toBe('clock');
  });

  it('knows one with hours, also when it gets below one', () => {
    expect(compare('Sale (01:23:45)', 'Sale (01:23:40)', 5)).toBe('clock');
    expect(compare('Sale 1:00:02', 'Sale 59:57', 5)).toBe('clock');
    expect(compare('Sale 1:00:02', 'Sale 0:59:57', 60)).toBe('other');
  });

  it('does not take a time for a clock because as many minutes have passed', () => {
    expect(compare('Book 10:30', 'Book 10:45', 15 * 60)).toBe('other');
    expect(compare('Book 10:30', 'Book 10:31', 60)).toBe('other');
  });

  it('is not sure when the next thing of a list is as far away as time has passed', () => {
    expect(compare('Book 10:30', 'Book 10:45', 15)).toBe('clock');
    expect(compare('Book 10:30', 'Book 00:10:30', 1)).toBe('clock');
  });
});

describe('times that are watched', () => {
  /** Show names one after the other, each with the milliseconds at which it is looked at. */
  const watch = (before: string, ...seen: [ms: number, name: string][]) => {
    let times: WatchedTime[] | undefined;
    let result: boolean | undefined;
    for (const [ms, name] of seen) {
      times = watchTimes(times, name, ms);
      result = haveRun(before, times, ms);
    }
    return result;
  };

  it('run when they are seen to go on', () => {
    expect(watch('Resend 1:00', [0, 'Resend 0:59'])).toBeUndefined();
    expect(watch('Resend 1:00', [0, 'Resend 0:59'], [900, 'Resend 0:58'])).toBe(true);
    expect(
      watch('Resend 1:00', [0, 'Resend 0:59'], [900, 'Resend 0:58'], [9000, 'Resend 0:58']),
    ).toBe(true);
  });

  it('do not run when they stand still, or have changed at another time', () => {
    expect(watch('Book 10:30', [0, 'Book 10:31'], [2400, 'Book 10:31'])).toBeUndefined();
    expect(watch('Book 10:30', [0, 'Book 10:31'], [2500, 'Book 10:31'])).toBe(false);
    expect(watch('Book 10:30', [0, 'Book 10:31'], [900, 'Book 10:45'])).toBeUndefined();
    expect(watch('Book 10:30', [0, 'Book 10:31'], [60_000, 'Book 11:31'])).toBeUndefined();
  });

  it('are watched one by one', () => {
    const ticks = (time: string): [number, string][] =>
      [0, 1, 2, 3].map((i) => [i * 900, `Book ${time}, 4:5${9 - i} left`]);
    expect(watch('Book 10:30, 5:00 left', ...ticks('10:31').slice(0, 3))).toBeUndefined();
    expect(watch('Book 10:30, 5:00 left', ...ticks('10:31'))).toBe(false);
    expect(watch('Book 10:30, 5:00 left', ...ticks('10:30').slice(0, 2))).toBe(true);
  });
});
