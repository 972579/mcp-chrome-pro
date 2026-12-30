import { describe, expect, it } from 'vitest';
import { isSameName } from '../packages/engine/src/names';

/** Compare two names that were read some seconds apart. */
const same = (before: string, now: string, seconds = 5) => isSameName(before, now, seconds * 1000);

describe('isSameName', () => {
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
    ['Book (10:30)', 'Book (14:45)'],
    ['支付（99.00）', '支付（129.00）'],
    ['Pay (1,299.00)', 'Pay (999.00)'],
    ['Pay (9.9)', 'Pay (19.9)'],
    ['上午场（10:30）', '上午场（10:45）'],
    ['Live [01:23:45]', 'Live [04:23:45]'],
  ])('does not take %s and %s for the same', (before, now) =>
    expect(same(before, now)).toBe(false),
  );

  it('knows a countdown and a stopwatch by how far they have come', () => {
    expect(same('Resend 1:02', 'Resend 0:57', 5)).toBe(true);
    expect(same('Stop 0:58', 'Stop 1:28', 30)).toBe(true);
    expect(same('Resend 1:02', 'Resend 0:57', 60)).toBe(false);
    expect(same('重新发送（0:59）', '重新发送（0:54）', 5)).toBe(true);
  });

  it('knows one with hours, also when it gets below one', () => {
    expect(same('Sale (01:23:45)', 'Sale (01:23:40)', 5)).toBe(true);
    expect(same('Sale 1:00:02', 'Sale 59:57', 5)).toBe(true);
    expect(same('Sale 1:00:02', 'Sale 0:59:57', 60)).toBe(false);
  });

  it('knows a clock by the minutes that have passed', () => {
    expect(same('Clock in 09:59', 'Clock in 10:00', 40)).toBe(true);
    expect(same('Clock in 09:59', 'Clock in 10:04', 300)).toBe(true);
    expect(same('Clock in 10:00', 'Clock in 09:30', 40)).toBe(false);
  });
});
