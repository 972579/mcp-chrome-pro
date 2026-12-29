/** Puts pictures of a page together for a model. */
import type { ImageContent } from '@mcp-chrome-pro/protocol';
import type { Box } from './pixels';
import { MAX_IMAGE_SIDE } from './screenshot';

/** Space between pictures. */
const GAP = 12;
/** Height of the line above a picture that has a name. */
const LABEL_HEIGHT = 26;
/** Pictures go next to each other up to this width. */
const ROW_WIDTH = 1600;

/** One of several pictures. */
export interface Picture {
  bitmap: ImageBitmap;
  /** Name above it. */
  label?: string;
  /** Parts to draw frames around. */
  regions?: Box[];
}

/**
 * Read an image that a screenshot returned.
 * @param image Image in base64.
 */
export async function bitmapOf({ data, mimeType }: ImageContent): Promise<ImageBitmap> {
  const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
  return createImageBitmap(new Blob([bytes], { type: mimeType }));
}

/** Write a drawing as a JPEG. */
async function imageOf(canvas: OffscreenCanvas): Promise<ImageContent> {
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { type: 'image', data: btoa(binary), mimeType: 'image/jpeg' };
}

/**
 * Work out where several pictures go.
 * @param sizes Their sizes, with the names above them.
 * @param columns How many are next to each other.
 * @returns The upper left corner of each, and the size of the whole.
 */
export function arrange(
  sizes: { width: number; height: number }[],
  columns: number,
): { corners: { x: number; y: number }[]; width: number; height: number } {
  const corners: { x: number; y: number }[] = [];
  let [width, height] = [0, 0];
  for (let from = 0; from < sizes.length; from += columns) {
    const row = sizes.slice(from, from + columns);
    const y = height && height + GAP;
    let x = 0;
    for (const size of row) {
      corners.push({ x, y });
      x += size.width + GAP;
    }
    width = Math.max(width, x - GAP);
    height = y + Math.max(...row.map((size) => size.height));
  }
  return { corners, width, height };
}

/**
 * Draw several pictures into one, so that they can be compared.
 * @param pictures The pictures.
 * @param columns How many go next to each other; as many as fit without it.
 */
export async function drawTogether(pictures: Picture[], columns?: number): Promise<ImageContent> {
  const above = pictures.some(({ label }) => label) ? LABEL_HEIGHT : 0;
  const sizes = pictures.map(({ bitmap: { width, height } }) => ({
    // A name needs some room, however small the picture is.
    width: above ? Math.max(width, 120) : width,
    height: height + above,
  }));
  const widest = Math.max(...sizes.map(({ width }) => width));
  const fitting = Math.max(1, Math.floor((ROW_WIDTH + GAP) / (widest + GAP)));
  const { corners, width, height } = arrange(sizes, columns ?? fitting);
  const scale = Math.min(1, MAX_IMAGE_SIDE / width, MAX_IMAGE_SIDE / height);
  const canvas = new OffscreenCanvas(Math.round(width * scale), Math.round(height * scale));
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#777';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.scale(scale, scale);
  context.strokeStyle = '#e8112d';
  context.lineWidth = 2 / scale;
  context.textBaseline = 'middle';
  context.font = `600 ${Math.min(24, 15 / scale)}px system-ui, sans-serif`;
  pictures.forEach(({ bitmap, label, regions = [] }, i) => {
    const { x, y } = corners[i];
    if (label) {
      context.fillStyle = '#fff';
      context.fillText(label, x + 6, y + LABEL_HEIGHT / 2, sizes[i].width - 12);
    }
    context.drawImage(bitmap, x, y + above);
    for (const box of regions)
      context.strokeRect(x + box.x - 2, y + above + box.y - 2, box.width + 4, box.height + 4);
  });
  return imageOf(canvas);
}
