import { describe, expect, it } from 'vitest';
import { pattern, relation } from '../packages/extension/src/background/measure';

const box = (x: number, y: number, width: number, height: number) => ({
  element: 'i',
  x,
  y,
  width,
  height,
});

describe('relation', () => {
  const a = box(0, 0, 100, 20);
  it.each([
    ['next to it', box(108, 0, 50, 20), '8px to the right; tops, middles, bottoms in line'],
    [
      'a little lower',
      box(108, 2, 50, 20),
      '8px to the right; tops differ by 2, middles differ by 2, bottoms differ by 2',
    ],
    [
      'centred',
      box(-60, -5, 50, 30),
      '10px to the left; middles in line; tops differ by -5, bottoms differ by 5',
    ],
    ['touching', box(100, 0, 50, 20), '0px to the right; tops, middles, bottoms in line'],
    ['below', box(0, 32, 60, 20), '12px below; left edges in line'],
    ['apart', box(110, 30, 5, 5), '10px to the right and 10px below'],
    [
      'inside',
      box(10, 5, 80, 10),
      'inside of it, with top 5, right 10, bottom 5, left 10 between the edges',
    ],
    [
      'around',
      box(-1, -1, 102, 22),
      'around it, with top 1, right 1, bottom 1, left 1 between the edges',
    ],
    ['across', box(90, 10, 50, 50), 'overlaps it by 10×10px'],
  ])('tells what is %s', (_, b, text) => expect(relation(a, b)).toBe(text));
});

describe('pattern', () => {
  it('sums up rows and columns', () => {
    expect(pattern([box(0, 0, 10, 10), box(15, 0, 10, 10), box(30, 0, 12, 10)])).toEqual([
      'a row with gaps of 5px',
      'widths 10, 12px',
      'all 10px in height',
    ]);
    expect(pattern([box(0, 0, 10, 10), box(0, 14, 10, 10), box(0, 30, 10, 10)])[0]).toBe(
      'a column with gaps of 4, 6px',
    );
    expect(pattern([box(0, 0, 10, 10), box(5, 5, 10, 10), box(0, 0, 10, 10)])).toHaveLength(2);
  });
});
