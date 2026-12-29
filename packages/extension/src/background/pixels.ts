/** Finds the parts of two images that differ. */

/** Pixels in the form of `ImageData`: four bytes each, row by row. */
export interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Side of the squares that changes are collected in. */
const CELL = 8;
/** Changes that are this many squares apart belong together, like the letters of a word. */
const REACH = 2;

/** Which squares of an image differ. */
export interface Difference {
  /** Share of all pixels, from 0 to 1. */
  share: number;
  columns: number;
  rows: number;
  /** For each square, row by row, the edges of what differs in it; undefined for equal ones. */
  cells: (Edges | undefined)[];
}

/** First and last changed pixel in both directions. */
interface Edges {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Compare two images from their upper left corners on. What only one of them has does not count;
 * that they have different sizes is for the caller to tell.
 * @param before First image.
 * @param after Second image.
 * @param threshold Largest difference of a colour channel that counts as equal, from 0 to 1.
 * @param ignored Areas that may differ.
 */
export function compareImages(
  before: Pixels,
  after: Pixels,
  threshold: number,
  ignored: Box[] = [],
): Difference {
  const width = Math.min(before.width, after.width);
  const height = Math.min(before.height, after.height);
  const [columns, rows] = [Math.ceil(width / CELL), Math.ceil(height / CELL)];
  const cells: Difference['cells'] = new Array(columns * rows);
  const limit = threshold * 255;
  let changed = 0;
  for (let y = 0; y < height; y += 1) {
    const masks = ignored.filter((box) => y >= box.y && y < box.y + box.height);
    for (let x = 0; x < width; x += 1) {
      const a = (y * before.width + x) * 4;
      const b = (y * after.width + x) * 4;
      if (
        Math.abs(before.data[a] - after.data[b]) <= limit &&
        Math.abs(before.data[a + 1] - after.data[b + 1]) <= limit &&
        Math.abs(before.data[a + 2] - after.data[b + 2]) <= limit
      )
        continue;
      if (masks.some((box) => x >= box.x && x < box.x + box.width)) continue;
      changed += 1;
      const at = Math.floor(y / CELL) * columns + Math.floor(x / CELL);
      const cell = cells[at];
      if (!cell) cells[at] = { left: x, top: y, right: x, bottom: y };
      else {
        cell.left = Math.min(cell.left, x);
        cell.right = Math.max(cell.right, x);
        cell.bottom = y;
      }
    }
  }
  return { share: width && height ? changed / (width * height) : 0, columns, rows, cells };
}

/**
 * Join changed squares that are close to each other.
 * @param difference Result of `compareImages`.
 * @returns A box around each group, the largest first.
 */
export function boxesOf({ columns, rows, cells }: Difference): Box[] {
  const seen = new Set<number>();
  const boxes: Box[] = [];
  for (let start = 0; start < cells.length; start += 1) {
    if (!cells[start] || seen.has(start)) continue;
    const edges = { ...cells[start]! };
    const open = [start];
    seen.add(start);
    while (open.length) {
      const at = open.pop()!;
      const cell = cells[at]!;
      edges.left = Math.min(edges.left, cell.left);
      edges.top = Math.min(edges.top, cell.top);
      edges.right = Math.max(edges.right, cell.right);
      edges.bottom = Math.max(edges.bottom, cell.bottom);
      const [column, row] = [at % columns, Math.floor(at / columns)];
      for (let r = Math.max(0, row - REACH); r <= Math.min(rows - 1, row + REACH); r += 1)
        for (
          let c = Math.max(0, column - REACH);
          c <= Math.min(columns - 1, column + REACH);
          c += 1
        ) {
          const next = r * columns + c;
          if (!cells[next] || seen.has(next)) continue;
          seen.add(next);
          open.push(next);
        }
    }
    const { left, top, right, bottom } = edges;
    boxes.push({ x: left, y: top, width: right - left + 1, height: bottom - top + 1 });
  }
  return boxes.sort((a, b) => b.width * b.height - a.width * a.height);
}
