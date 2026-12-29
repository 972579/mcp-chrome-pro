import { describe, expect, it } from 'vitest';
import { boxesOf, compareImages, type Box } from '../packages/extension/src/background/pixels';

/** White image with black boxes. */
const image = (width: number, height: number, boxes: Box[] = [], shade = 0) => {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const box of boxes)
    for (let y = box.y; y < box.y + box.height; y += 1)
      for (let x = box.x; x < box.x + box.width; x += 1)
        data.fill(shade, (y * width + x) * 4, (y * width + x) * 4 + 3);
  return { data, width, height };
};
const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

describe('compareImages', () => {
  it('finds exactly what differs, the largest region first', () => {
    const [small, large] = [box(3, 5, 7, 2), box(100, 60, 40, 30)];
    const difference = compareImages(image(200, 120), image(200, 120, [small, large]), 0.1);
    expect(difference.share).toBeCloseTo((14 + 1200) / 24_000);
    expect(boxesOf(difference)).toEqual([large, small]);
    expect(boxesOf(compareImages(image(200, 120), image(200, 120), 0.1))).toEqual([]);
  });

  it('joins what is close together, like letters', () => {
    const letters = Array.from({ length: 5 }, (_, i) => box(10 + i * 12, 20, 6, 9));
    expect(boxesOf(compareImages(image(200, 60), image(200, 60, letters), 0.1))).toEqual([
      box(10, 20, 54, 9),
    ]);
  });

  it('leaves out ignored areas and slight shades', () => {
    const [clock, title] = [box(10, 10, 50, 10), box(10, 80, 30, 10)];
    const after = image(200, 120, [clock, title]);
    const ignored = [box(8.5, 9.5, 60, 12)];
    expect(boxesOf(compareImages(image(200, 120), after, 0.1, ignored))).toEqual([title]);
    const faint = image(200, 120, [clock], 235);
    expect(compareImages(image(200, 120), faint, 0.1).share).toBe(0);
    expect(compareImages(image(200, 120), faint, 0.05).share).toBeGreaterThan(0);
  });

  it('compares the common part of images of different sizes', () => {
    const difference = compareImages(image(100, 50), image(120, 80, [box(90, 40, 30, 40)]), 0.1);
    expect(boxesOf(difference)).toEqual([box(90, 40, 10, 10)]);
  });
});
